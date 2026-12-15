"""PDF generation for ERP documents."""

import logging
import io
import re
import os
from dataclasses import dataclass
from jinja2 import Environment, FileSystemLoader, ChoiceLoader
from weasyprint import HTML
from lambda_erp.database import get_db
from api.services import load_document, get_document_class
from api.pdf_contract import prepare, validate_rendered_pdf, PDFError, register_pdf_state_labels, line_deduction  # noqa: F401
from api.remarks_md import render_remarks
from lambda_erp.controllers.taxes_and_totals import split_by_frequency

TEMPLATE_DIR = os.path.join(os.path.dirname(__file__), "templates")

# Extension seam: deployment plugins can register their own template
# directories (searched BEFORE the built-in one) to override document.html with
# custom branding/styling. The render context in generate_pdf is unchanged, so
# a custom template just re-styles the same data.
_plugin_template_dirs: list[str] = []


def _build_loader():
    return ChoiceLoader(
        [FileSystemLoader(d) for d in _plugin_template_dirs] + [FileSystemLoader(TEMPLATE_DIR)]
    )


_jinja_env = Environment(loader=_build_loader(), autoescape=True)


def register_pdf_template_dir(path: str) -> None:
    """Register a directory of PDF templates searched before the built-in ones.

    Call from a plugin's register(). Drop a `document.html` (and/or other
    templates) in `path` to override the built-in PDF layout with your own
    styling — the template receives the same context generate_pdf() builds
    (doc, title, company_info, party_info, currency, meta_fields, items, taxes,
    page_size, ...). Later registrations win.
    """
    if path and path not in _plugin_template_dirs:
        _plugin_template_dirs.insert(0, path)
        _jinja_env.loader = _build_loader()


_pdf_context_providers = []


def register_pdf_context(fn) -> None:
    """Register a provider that augments the PDF render context.

    `fn(doctype, name, context)` is called just before rendering with the
    assembled context (doc, company_info, party_info, currency, items, …) and
    may return a dict of EXTRA keys to merge in — e.g. a computed Swiss QR-bill
    image for invoices. Lets a deployment add per-document content the template
    can't compute itself. Return None when inapplicable. Exceptions fail the
    export so required content cannot silently disappear.
    """
    _pdf_context_providers.append(fn)

# Document type → (title, party_field, party_name_field, party_doctype, party_label)
DOC_CONFIG = {
    "Quotation":        ("Quotation",        "customer", "customer_name", "Customer", "Customer"),
    "Sales Order":      ("Sales Order",      "customer", "customer_name", "Customer", "Customer"),
    "POS Invoice":      ("POS Invoice",      "customer", "customer_name", "Customer", "Customer"),
    "Sales Invoice":    ("Sales Invoice",    "customer", "customer_name", "Customer", "Customer"),
    "Purchase Order":   ("Purchase Order",   "supplier", "supplier_name", "Supplier", "Supplier"),
    "Purchase Invoice": ("Purchase Invoice", "supplier", "supplier_name", "Supplier", "Supplier"),
    "Delivery Note":    ("Delivery Note",    "customer", "customer_name", "Customer", "Customer"),
    "Purchase Receipt": ("Purchase Receipt", "supplier", "supplier_name", "Supplier", "Supplier"),
}

SHOW_WAREHOUSE = {"Delivery Note", "Purchase Receipt"}

# Internal audit/housekeeping columns omitted from auto-hydrated linked records.
_INTERNAL_LINK_COLUMNS = frozenset({"creation", "modified", "discarded"})
# Master/record types never auto-hydrated into customer-facing PDFs via generic LINK_FIELDS.
_SKIP_AUTO_LINK_TARGETS = frozenset({"Account", "Cost Center", "User"})
# Header / child link fields that already have dedicated context names.
_DEDICATED_HEADER_LINKS = frozenset({"customer", "supplier", "company"})
_DEDICATED_ITEM_LINKS = frozenset({"item_code", "warehouse"})

# Columns of linked records that are never offered to PDF templates: internal
# configuration and commercial data a customer document must not show, even by
# a template mistake. Plugins add their own with `register_internal_pdf_fields`.
_INTERNAL_PDF_FIELDS: dict[str, set[str]] = {
    "Customer": {"credit_limit", "default_price_list"},
    "Supplier": {"default_price_list"},
    "Company": {"default_price_list", "default_sales_tax_template", "default_purchase_tax_template",
                "proposal_cover_template"},
    "Item": {"valuation_method"},
    "Warehouse": {"account"},
    "Asset": {"purchase_value", "purchase_date", "notes"},
    "Batch": {"blocked", "blocked_reason"},
}


def register_internal_pdf_fields(doctype: str, *fields: str) -> None:
    """Mark columns of `doctype` as internal: auto-hydrated linked records and the
    template field reference leave them out (e.g. a plugin's internal rating)."""
    _INTERNAL_PDF_FIELDS.setdefault(doctype, set()).update(fields)


def is_internal_pdf_field(doctype: str, column: str) -> bool:
    """Internal columns of a linked record: marked ones, ledger accounts and cost centers."""
    return (column in _INTERNAL_LINK_COLUMNS or column in _INTERNAL_PDF_FIELDS.get(doctype, ())
            or column.endswith("_account") or "cost_center" in column)


_PARTY_BASELINE_FIELDS = ("email", "phone", "address", "city", "zip_code", "country", "tax_id")
_COMPANY_BASELINE_FIELDS = ("company_name", "email", "phone", "address", "city", "zip_code", "country", "tax_id", "iban")


def _get_dict(row):
    """Convert a database row to a plain dict."""
    if row is None:
        return {}
    if isinstance(row, dict):
        return row
    return dict(row) if row else {}


def _clean_linked_record(doctype: str, row) -> dict:
    """Return a permission-redacted copy of a linked DB row without internal columns."""
    from lambda_erp import permissions
    data = permissions.redact_document(doctype, _get_dict(row)) or {}
    return {k: v for k, v in data.items() if not is_internal_pdf_field(doctype, k)}


def _load_linked_rows(db, doctype: str, names, *, baseline_fields: tuple[str, ...] = ()) -> dict[str, dict]:
    """Batch-load linked records for PDF rendering, respecting read permissions and hidden fields.

    When the current principal may read `doctype`, loads all non-internal columns
    (redacting hidden fields) so any new core or plugin column is automatically
    available in PDF templates. If `doctype` is not readable under a restricted
    profile, falls back to `baseline_fields` (if any) so standard letterhead/party
    printing still works without leaking extra data.
    """
    from lambda_erp import permissions
    keys = sorted({str(n) for n in names if n})
    if not keys or not db._get_table_columns(doctype):
        return {}
    result: dict[str, dict] = {}
    if permissions.can(doctype, "read"):
        # Full rows only for records inside the principal's record scope (customer,
        # warehouse, ... rules), the same rows `require_record_visible` allows.
        conditions = permissions.record_conditions(doctype)
        scope_sql = f' AND ({" AND ".join(conditions)})' if conditions else ""
        placeholders = ", ".join("?" for _ in keys)
        rows = db.sql(f'SELECT * FROM "{doctype}" WHERE name IN ({placeholders}){scope_sql}', keys)
        result = {row["name"]: _clean_linked_record(doctype, row) for row in rows}
        keys = [key for key in keys if key not in result]
    if not keys or not baseline_fields:
        return result
    # Not readable, or outside the record scope: only what letterhead and address printing
    # need (as before auto-hydration), so the document the user may render stays complete.
    cols = [c for c in ("name", *baseline_fields) if c in db._get_table_columns(doctype)]
    if "name" not in cols:
        return result
    col_sql = ", ".join(f'"{c}"' for c in cols)
    placeholders = ", ".join("?" for _ in keys)
    rows = db.sql(f'SELECT {col_sql} FROM "{doctype}" WHERE name IN ({placeholders})', keys)
    result.update({row["name"]: _clean_linked_record(doctype, row) for row in rows})
    return result


def _load_batch_rows(db, pairs: set[tuple[str, str]]) -> dict[tuple[str, str], dict]:
    """Batch-load `Batch` master rows keyed by `(item_code, batch_no)`."""
    from lambda_erp import permissions
    if not pairs or not permissions.can("Batch", "read") or not db._get_table_columns("Batch"):
        return {}
    item_codes = sorted({code for code, _ in pairs if code})
    if not item_codes:
        return {}
    placeholders = ", ".join("?" for _ in item_codes)
    conditions = permissions.record_conditions("Batch")
    scope_sql = f' AND ({" AND ".join(conditions)})' if conditions else ""
    rows = db.sql(f'SELECT * FROM "Batch" WHERE item_code IN ({placeholders}){scope_sql}', item_codes)
    out: dict[tuple[str, str], dict] = {}
    for row in rows:
        key = (row.get("item_code") or "", row.get("batch_no") or "")
        if key in pairs:
            out[key] = _clean_linked_record("Batch", row)
    return out


def _load_delivery_note_items(db, names: set[str]) -> dict[str, dict]:
    """Batch-load upstream `Delivery Note Item` rows (for invoices linked via `dn_detail`)."""
    from lambda_erp import permissions
    keys = sorted({str(n) for n in names if n})
    if not keys or not permissions.can("Delivery Note", "read") or not db._get_table_columns("Delivery Note Item"):
        return {}
    hidden = permissions.hidden_fields("Delivery Note", "items") | _INTERNAL_LINK_COLUMNS | {"parent"}
    placeholders = ", ".join("?" for _ in keys)
    conditions = permissions.record_conditions("Delivery Note")
    scope_sql = (f' AND parent IN (SELECT name FROM "Delivery Note" WHERE {" AND ".join(conditions)})'
                 if conditions else "")
    rows = db.sql(f'SELECT * FROM "Delivery Note Item" WHERE name IN ({placeholders}){scope_sql}', keys)
    return {
        row["name"]: {k: v for k, v in _get_dict(row).items()
                      if k not in hidden and not is_internal_pdf_field("Delivery Note Item", k)}
        for row in rows
    }


def _merge_link_context(target: dict, extra: dict, where: str) -> None:
    """Add auto-discovered `<field>_info` entries without replacing anything the
    renderer already provides (e.g. a plugin link field named `party` must not
    replace `party_info`, nor crash rendering with a duplicate keyword)."""
    for key, value in extra.items():
        if key in target:
            logging.getLogger(__name__).warning(
                "PDF context for %s: linked record %r not added, the name is already in use", where, key)
            continue
        target[key] = value


def extra_pdf_links(doctype: str) -> tuple[dict[str, str], dict[str, str]]:
    """Return `(header_links, item_links)` discovered from the Document class's LINK_FIELDS.

    Each maps `<field_name> -> <target_doctype>`, excluding links that already have
    dedicated context variables (`party_info`, `company_info`, `item.item`,
    `item.warehouse_info`) and internal accounting/user references.
    """
    from api.services import DOCUMENT_CLASSES
    cls = DOCUMENT_CLASSES.get(doctype)
    if cls is None:
        return {}, {}
    header_links = {
        field: target
        for field, target in (getattr(cls, "LINK_FIELDS", None) or {}).items()
        if field not in _DEDICATED_HEADER_LINKS and target not in _SKIP_AUTO_LINK_TARGETS
    }
    item_links = {
        field: target
        for field, target in ((getattr(cls, "CHILD_LINK_FIELDS", None) or {}).get("items") or {}).items()
        if field not in _DEDICATED_ITEM_LINKS and target not in _SKIP_AUTO_LINK_TARGETS
    }
    return header_links, item_links


def _enrich_items(db, doctype: str, items: list[dict]) -> None:
    """Attach permission-filtered linked records (`item`, `batch`, `warehouse_info`,
    `delivery_note_item`, and any extra CHILD_LINK_FIELDS) onto every line item."""
    if not items:
        return

    # Upstream Delivery Note Item rows (e.g. Sales Invoice lines billed from a Delivery Note).
    dn_detail_ids = {item.get("dn_detail") for item in items if item.get("dn_detail")}
    dn_items = _load_delivery_note_items(db, dn_detail_ids) if dn_detail_ids else {}

    # Item master rows.
    item_codes = {item.get("item_code") for item in items if item.get("item_code")}
    item_masters = _load_linked_rows(db, "Item", item_codes, baseline_fields=("item_name",))

    # Warehouse master rows.
    warehouses = {item.get("warehouse") for item in items if item.get("warehouse")}
    warehouse_masters = _load_linked_rows(db, "Warehouse", warehouses, baseline_fields=("warehouse_name",))

    # Batch master rows (using the line's batch_no, or the linked Delivery Note Item's batch_no).
    batch_pairs: set[tuple[str, str]] = set()
    for item in items:
        code = item.get("item_code")
        dn_row = dn_items.get(item.get("dn_detail") or "", {})
        batch_no = item.get("batch_no") or dn_row.get("batch_no")
        if code and batch_no:
            batch_pairs.add((code, batch_no))
    batch_masters = _load_batch_rows(db, batch_pairs)

    # Extra CHILD_LINK_FIELDS declared on the document class (core or plugin).
    _, extra_item_links = extra_pdf_links(doctype)
    extra_loaded = {
        field: _load_linked_rows(db, target, {item.get(field) for item in items if item.get(field)})
        for field, target in extra_item_links.items()
    }

    for item in items:
        code = item.get("item_code") or ""
        dn_row = dn_items.get(item.get("dn_detail") or "", {})
        item["delivery_note_item"] = dn_row

        # Propagate batch_no / serial_no from linked Delivery Note Item when the invoice line omits them.
        if not item.get("batch_no") and dn_row.get("batch_no"):
            item["batch_no"] = dn_row["batch_no"]
        if not item.get("serial_no") and dn_row.get("serial_no"):
            item["serial_no"] = dn_row["serial_no"]

        master = item_masters.get(code, {})
        item["item"] = master
        if code and not item.get("item_name") and master.get("item_name"):
            item["item_name"] = master["item_name"]

        wh_code = item.get("warehouse") or ""
        wh = warehouse_masters.get(wh_code, {})
        item["warehouse_info"] = wh
        if wh_code and (doctype in SHOW_WAREHOUSE or wh):
            item["warehouse_name"] = wh.get("warehouse_name") or wh_code

        batch_no = item.get("batch_no") or ""
        batch = batch_masters.get((code, batch_no), {}) if (code and batch_no) else {}
        item["batch"] = batch
        if batch.get("expiry_date") and not item.get("expiry_date"):
            item["expiry_date"] = str(batch["expiry_date"])[:10]

        for field, rows_by_name in extra_loaded.items():
            _merge_link_context(item, {f"{field}_info": rows_by_name.get(item.get(field) or "", {})}, f"{doctype} line")


@dataclass(frozen=True)
class RenderedPDF:
    data: bytes
    modified: str | None
    status: str
    warnings: list
    payment_reference: str | None = None


# Placeholders the printed texts (intro and notes/terms) may use, e.g. a default
# closing text "Gültig bis {{ valid_till }}". Plain substitution, not Jinja:
# unknown names stay as written.
TEXT_PLACEHOLDERS = ("name", "customer_name", "party_name", "company", "transaction_date", "posting_date",
                     "bill_no", "bill_date", "valid_till", "due_date", "delivery_date", "schedule_date", "currency")
_PLACEHOLDER = re.compile(r"\{\{\s*(" + "|".join(TEXT_PLACEHOLDERS) + r")\s*\}\}")


def add_line_deductions(items):
    """Lines with a labelled deduction print the full price and, below it,
    the deduction: item.gross_rate, item.gross_amount, item.discount_total
    (the deduction for the whole line, positive) and item.discount_label."""
    for item in items:
        deduction = line_deduction(item)
        if deduction:
            item["gross_rate"], item["gross_amount"] = deduction["gross_rate"], deduction["gross_amount"]
            item["discount_total"], item["discount_label"] = deduction["amount"], deduction["label"]
        else:
            item["discount_total"] = 0
        add_order_unit(item)


def add_order_unit(item):
    """A line ordered in a further unit of the item (lambda_erp/units.py) is
    stored per stock unit. For printing it also gets the price per ordered
    unit: item.order_rate (and item.order_gross_rate before a deduction), next
    to item.order_qty and item.order_uom. item.ordered_in_unit says whether
    the line has them."""
    try:
        factor = float(item.get("conversion_factor") or 0)
    except (TypeError, ValueError):
        factor = 0
    ordered = bool(item.get("order_uom")) and factor > 0
    item["ordered_in_unit"] = ordered
    if ordered:
        item["order_rate"] = round(float(item.get("rate") or 0) * factor, 2)
        if item.get("gross_rate") is not None:
            item["order_gross_rate"] = round(float(item.get("gross_rate") or 0) * factor, 2)


def fill_text_placeholders(text, doc, party_name=None, company_name=None) -> str:
    if not text:
        return ""
    party = party_name or doc.get("customer_name") or doc.get("supplier_name")
    values = {field: doc.get(field) for field in TEXT_PLACEHOLDERS}
    # customer_name is the document's party (a supplier on purchase orders).
    values.update(customer_name=party, party_name=party, company=company_name or doc.get("company"))
    return _PLACEHOLDER.sub(lambda m: str(values.get(m.group(1)) or ""), text)


def require_exportable(doctype: str) -> None:
    """A PDF shows the whole document, so a caller whose access profile hides
    some of its fields (or the export action) gets no PDF of it at all, also
    not one that was archived or generated earlier."""
    from lambda_erp import permissions
    from lambda_erp.exceptions import PermissionDenied
    permissions.require(doctype, "export")
    if permissions.has_hidden_fields(doctype):
        raise PermissionDenied(f"Your access profile hides fields of {doctype}, so you cannot export it as PDF")


def generate_pdf(doctype_slug: str, name: str) -> bytes:
    return render_document_pdf(doctype_slug, name).data


def render_document_pdf(doctype_slug: str, name: str) -> RenderedPDF:
    """Single validated renderer used by UI, REST, MCP and generated files.

    A submitted document with an archived PDF returns the file as issued
    (api/pdf_templates.py); otherwise it renders with its PDF template.
    """
    from api import pdf_templates
    from api.pdf_contract import state_for
    doctype, cls = get_document_class(doctype_slug)
    if not cls:
        raise PDFError(f'Unknown PDF document type: {doctype_slug}', code='pdf_unsupported')
    require_exportable(doctype)
    doc = load_document(doctype_slug, name)
    archived = pdf_templates.archived_pdf(doctype, doc)
    if archived is not None:
        return RenderedPDF(archived, doc.get('modified'), state_for(doctype, doc), [])
    return render_pdf_for(doctype, name, doc, pdf_templates.layout_for(doctype, doc))


def render_pdf_for(doctype: str, name: str, doc: dict, layout=None, *, blocked=None) -> RenderedPDF:
    """Render and validate `doc` (a loaded document dict), optionally with a
    PDF template layout. URLs a user template tried to load are appended to
    `blocked`."""
    contract = prepare(doctype, doc)
    kind = contract['profile'].kind
    tokens = contract['tokens']
    captured: dict[str, str] = {}
    try:
        if kind == 'proposal':
            result = _render_proposal_pdf(name, doc, contract, layout, blocked)
        elif kind == 'commercial':
            result = _render_commercial_pdf(doctype, name, doc, contract, layout, blocked, captured=captured)
        elif doctype == 'Delivery Note':
            result = _render_commercial_pdf(doctype, name, doc, contract, layout, blocked, file='delivery_note.html', captured=captured)
            tokens = contract['core_tokens']
        elif doctype == 'Reservation':
            result = _render_reservation_pdf(name, doc, contract, layout, blocked)
            tokens = contract['core_tokens']
        else:
            result = _render_record_pdf(doctype, name, doc, contract)
    except PDFError:
        raise
    except Exception as exc:
        raise PDFError(f'PDF rendering failed for {doctype} {name}: {exc}', code='pdf_render_failed') from exc
    validate_rendered_pdf(result, tokens)
    return RenderedPDF(
        result, doc.get('modified'), contract['status'], contract['warnings'],
        payment_reference=captured.get('payment_reference'),
    )


def _finish(doctype, name, context, file, layout=None, blocked=None, *, captured=None):
    """Let plugins add to the context, then render it with `layout` (a PDF
    template) or the built-in `file`."""
    from api import pdf_templates
    for provider in _pdf_context_providers:
        try:
            extra = provider(doctype, name, context)
            if extra:
                context.update(extra)
                pdf_templates.note_provided_variables(doctype, [key for key, value in extra.items() if value])
        except Exception as exc:
            raise PDFError('PDF context provider failed', code='pdf_context_failed') from exc

    if captured is not None:
        ref = context.get("payment_reference") or context.get("qr_reference")
        if isinstance(ref, str) and ref.strip():
            captured["payment_reference"] = ref.strip()

    if layout is not None:
        data, urls = pdf_templates.render_html(layout, context)
        if blocked is not None:
            blocked.extend(urls)
        return data

    template = _jinja_env.get_template(file)
    # base_url = the resolved template's own directory, so a template (e.g. a
    # plugin's branded override) can reference sibling assets — logo.png, fonts,
    # CSS — by relative path. Falls back to the built-in templates dir.
    base_url = template.filename or os.path.join(TEMPLATE_DIR, file)
    return HTML(string=template.render(**context), base_url=base_url).write_pdf()


def _render_commercial_pdf(doctype, name, doc, contract, layout=None, blocked=None, file="document.html", *, captured=None):
    db = get_db()
    config = DOC_CONFIG.get(doctype)
    if not config:
        raise PDFError(f'No commercial PDF mapping for {doctype}', code='pdf_unsupported')

    title, party_field, party_name_field, party_doctype, party_label = config

    # Credit note / debit note titles
    if doc.get("is_return"):
        if doctype in {"Sales Invoice", "POS Invoice"}:
            title = "Credit Note"
        elif doctype == "Purchase Invoice":
            title = "Debit Note"
        else:
            title = f"{title} (Return)"

    # Party info — full redacted master row so any new column is automatically available.
    party_name = doc.get(party_name_field or "", "") or doc.get(party_field or "", "")
    party_info = {}
    if party_field and party_doctype and doc.get(party_field):
        baseline = (party_name_field, *_PARTY_BASELINE_FIELDS) if party_name_field else _PARTY_BASELINE_FIELDS
        party_info = _load_linked_rows(db, party_doctype, {doc[party_field]}, baseline_fields=baseline).get(doc[party_field], {})
        # Show the party's CURRENT name from the master, so a later
        # correction (e.g. fixing a typo) appears on the PDF — consistent
        # with the address fields, which are already looked up live. The
        # name stored on the document is only a fallback for when the
        # master record no longer exists.
        live_name = party_info.get(party_name_field) if party_name_field else None
        if live_name:
            party_name = live_name

    # Company info — full redacted master row.
    company_id = doc.get("company", "")
    company_name = company_id  # fallback to the id if the master is gone
    company_info = (
        _load_linked_rows(db, "Company", {company_id}, baseline_fields=_COMPANY_BASELINE_FIELDS).get(company_id, {})
        if company_id else {}
    )
    if company_info:
        company_name = company_info.get("company_name") or company_id

    # Currency
    currency = doc["currency"]

    # Meta fields (varies by doc type)
    meta_fields = []
    if doc.get("posting_date"):
        meta_fields.append({"label": "Date", "value": doc["posting_date"]})
    elif doc.get("transaction_date"):
        meta_fields.append({"label": "Date", "value": doc["transaction_date"]})
    if doc.get("due_date"):
        meta_fields.append({"label": "Due Date", "value": doc["due_date"]})
    if doc.get("bill_no"):
        meta_fields.append({"label": "Supplier Invoice No.", "value": doc["bill_no"]})
    if doc.get("bill_date"):
        meta_fields.append({"label": "Supplier Invoice Date", "value": doc["bill_date"]})
    if doc.get("valid_till"):
        meta_fields.append({"label": "Valid Till", "value": doc["valid_till"]})
    if doc.get("delivery_date"):
        meta_fields.append({"label": "Delivery Date", "value": doc["delivery_date"]})
    elif doc.get("schedule_date"):
        meta_fields.append({"label": "Delivery Date", "value": doc["schedule_date"]})
    if doc.get("return_against"):
        meta_fields.append({"label": "Return Against", "value": doc["return_against"]})
    if doc.get("status"):
        meta_fields.append({"label": "Status", "value": doc["status"]})

    # Items — enrich with linked Item, Batch (including expiry_date), Warehouse,
    # upstream Delivery Note Item, and any extra CHILD_LINK_FIELDS.
    items = doc.get("items", [])
    _enrich_items(db, doctype, items)
    add_line_deductions(items)

    # Extra header LINK_FIELDS declared on the document class (core or plugin).
    header_links, _ = extra_pdf_links(doctype)
    extra_header_context = {
        f"{field}_info": (
            _load_linked_rows(db, target, {doc[field]}).get(doc[field], {})
            if doc.get(field) else {}
        )
        for field, target in header_links.items()
    }

    taxes = doc.get("taxes", [])

    # Page size setting
    page_size_row = db.sql('SELECT value FROM "Settings" WHERE key = \'pdf_page_size\'')
    page_size = page_size_row[0]["value"] if page_size_row else "A4"

    # Billing-frequency split: recurring line groups for the per-period blocks,
    # and whether to show the frequency column at all (any recurring line, or a
    # `>>` price line in the notes — which renders in that same column).
    _one_time, recurring_summary = split_by_frequency(doc)
    _remarks = fill_text_placeholders(doc.get("remarks"), doc, party_name, company_name)
    show_frequency = bool(recurring_summary) or any(
        line.lstrip().startswith(">>") for line in _remarks.splitlines()
    )

    # The document's own addresses (lambda_erp/addresses.py): a delivery note
    # is addressed to where the goods go, everything else to where the
    # invoice goes, with the delivery address below it when it differs.
    from lambda_erp.addresses import delivery_instructions, document_address_lines
    billing_lines = document_address_lines(doc, "billing")
    shipping_lines = document_address_lines(doc, "shipping")
    if file == "delivery_note.html":
        address_lines, delivery_lines = shipping_lines or billing_lines, []
    else:
        address_lines = billing_lines
        delivery_lines = shipping_lines if shipping_lines and shipping_lines != billing_lines else []

    context = dict(
        doc=doc,
        pdf_status=contract["status"],
        pdf_state_notice=contract["notice"],
        pdf_warnings=contract["warnings"],
        title=title,
        company_name=company_name,
        company_info=company_info,
        party_label=party_label,
        party_name=party_name,
        party_info=party_info,
        address_lines=address_lines,
        delivery_lines=delivery_lines,
        delivery_label="Delivery address",
        delivery_instructions=delivery_instructions(doc) if file == "delivery_note.html" else None,
        # The customer's note for this document type, as copied onto the document
        # (lambda_erp/addresses.py apply_customer_note).
        customer_note=(doc.get("customer_note") or "").strip() or None,
        currency=currency,
        meta_fields=meta_fields,
        items=items,
        taxes=taxes,
        show_warehouse=doctype in SHOW_WAREHOUSE,
        page_size=page_size,
        # Notes / Terms rendered from a small markup subset (headings, bold/
        # italic, right-aligned price lines) into safe HTML; templates style the
        # emitted classes. Falls back to plain `doc.remarks` if a template
        # doesn't use it. See api/remarks_md.py.
        remarks_html=render_remarks(_remarks),
        # The offer's intro text (above the lines), same markup. Templates
        # decide where either text prints.
        intro_html=render_remarks(fill_text_placeholders(doc.get("intro_text"), doc, party_name, company_name)),
        # Billing-frequency split (offers with recurring lines). `recurring_summary`
        # is the per-period totals (one entry per Monatlich/Quartalsweise/… group);
        # the doc's own net_total/grand_total already reflect the one-time part only.
        # `show_frequency` tells a template to render the (untitled) frequency column,
        # true when any line is recurring OR the notes carry a `>>` price line.
        recurring_summary=recurring_summary,
        show_frequency=show_frequency,
    )
    _merge_link_context(context, extra_header_context, doctype)

    # Deployment plugins may augment the context (e.g. a Swiss QR-bill image for
    # invoices). Provider errors must fail the export.
    if captured is not None:
        return _finish(doctype, name, context, file, layout, blocked, captured=captured)
    return _finish(doctype, name, context, file, layout, blocked)


def _append_pdf(base_pdf: bytes, extra_pdf: bytes) -> bytes:
    """A supplied appendix is required output; corruption must be reported."""
    from pypdf import PdfReader, PdfWriter
    try:
        writer = PdfWriter()
        for src in (base_pdf, extra_pdf):
            reader = PdfReader(io.BytesIO(src))
            if not reader.pages:
                raise ValueError('Empty appendix')
            for page in reader.pages:
                writer.add_page(page)
        out = io.BytesIO()
        writer.write(out)
        return out.getvalue()
    except Exception as exc:
        raise PDFError('Proposal appendix is not a readable PDF', code='pdf_invalid_appendix') from exc


def generate_proposal_pdf(name: str) -> bytes:
    # Keep the public extension import; all paths use the shared contract.
    return generate_pdf('proposal', name)


def _render_proposal_pdf(name, proposal, contract, layout=None, blocked=None):
    db = get_db()
    # Customer (party) — looked up live so a corrected name/address shows.
    party_name = proposal.get("customer_name") or proposal.get("customer") or ""
    party_info = {}
    if proposal.get("customer"):
        party_info = _load_linked_rows(
            db, "Customer", {proposal["customer"]},
            baseline_fields=("customer_name", *_PARTY_BASELINE_FIELDS, "contact_person", "contact_email", "contact_phone"),
        ).get(proposal["customer"], {})
        party_name = party_info.get("customer_name") or party_name

    # Company / letterhead.
    company_id = proposal.get("company", "") or ""
    company_name = company_id
    company_info = (
        _load_linked_rows(db, "Company", {company_id}, baseline_fields=_COMPANY_BASELINE_FIELDS).get(company_id, {})
        if company_id else {}
    )
    if company_info:
        company_name = company_info.get("company_name") or company_id

    # Build the lettered positions from the referenced quotations (idx order).
    positions = []
    rows = sorted(proposal.get("quotations", []) or [], key=lambda r: r.get("idx") or 0)
    for i, row in enumerate(rows):
        qname = row.get("quotation")
        if not qname:
            raise PDFError('Proposal PDF requires a Quotation in every row')
        quote = load_document("quotation", qname)
        if quote.get('company') != proposal.get('company') or quote.get('customer') != proposal.get('customer'):
            raise PDFError('Proposal PDF: quotation company and customer must match')
        quote_contract = prepare('Quotation', quote)
        # Each included offer must be rendered completely. A non-final state
        # (draft, cancelled, discarded) is printed beside its number.
        contract['tokens'].extend(quote_contract['tokens'])
        contract['warnings'].extend(quote_contract['warnings'])
        items = quote.get("items", []) or []
        _enrich_items(db, "Quotation", items)
        add_line_deductions(items)
        default_title = items[0].get("item_name") if items else qname
        positions.append({
            "letter": chr(ord("A") + i),
            "quotation": qname,
            "pdf_status": quote_contract["status"],
            "pdf_state_notice": quote_contract["notice"],
            "title": row.get("position_title") or default_title or qname,
            "blurb": row.get("position_blurb") or quote.get("remarks") or "",
            "is_recommended": bool(row.get("is_recommended")),
            "currency": quote["currency"],
            "net_total": quote["net_total"],
            "grand_total": quote["grand_total"],
            "total_taxes_and_charges": quote["total_taxes_and_charges"],
            "taxes": quote.get("taxes") or [],
            "recurring_summary": split_by_frequency(quote)[1],
            "items": items,
        })

    # Page size setting (shared with the single-document path).
    page_size_row = db.sql('SELECT value FROM "Settings" WHERE key = \'pdf_page_size\'')
    page_size = page_size_row[0]["value"] if page_size_row else "A4"

    context = dict(
        proposal=proposal,
        doc=proposal,
        pdf_status=contract["status"],
        pdf_state_notice=contract["notice"],
        pdf_warnings=contract["warnings"],
        title=proposal.get("title") or "Offerte",
        company_name=company_name,
        company_info=company_info,
        party_name=party_name,
        party_info=party_info,
        positions=positions,
        page_size=page_size,
    )
    pdf_bytes = _finish("Proposal", name, context, "proposal.html", layout, blocked)

    # Staple the uploaded appendix (stored as a blob) onto the end.
    appendix = db.sql('SELECT data FROM "Proposal Appendix" WHERE parent = ?', [name])
    if appendix and appendix[0].get("data"):
        data = appendix[0]["data"]
        if isinstance(data, memoryview):
            data = data.tobytes()
        if data:
            pdf_bytes = _append_pdf(pdf_bytes, bytes(data))

    return pdf_bytes


def _render_reservation_pdf(name, doc, contract, layout=None, blocked=None):
    """A reservation confirmation for the customer (or supplier) it is for."""
    db = get_db()
    company_id = doc.get("company") or ""
    company_info = (
        _load_linked_rows(db, "Company", {company_id}, baseline_fields=_COMPANY_BASELINE_FIELDS).get(company_id, {})
        if company_id else {}
    )
    party_type, party = doc.get("party_type"), doc.get("party")
    party_info = {}
    if party_type in ("Customer", "Supplier") and party:
        name_field = "customer_name" if party_type == "Customer" else "supplier_name"
        party_info = _load_linked_rows(
            db, party_type, {party}, baseline_fields=(name_field, *_PARTY_BASELINE_FIELDS),
        ).get(party, {})
    asset = (
        _load_linked_rows(db, "Asset", {doc["asset"]}, baseline_fields=("asset_name", "asset_tag")).get(doc["asset"], {})
        if doc.get("asset") else {}
    )
    item_info = (
        _load_linked_rows(db, "Item", {doc["item_code"]}, baseline_fields=("item_name",)).get(doc["item_code"], {})
        if doc.get("item_code") else {}
    )
    warehouse_info = (
        _load_linked_rows(db, "Warehouse", {doc["warehouse"]}, baseline_fields=("warehouse_name",)).get(doc["warehouse"], {})
        if doc.get("warehouse") else {}
    )

    def stamp(value):
        from datetime import datetime
        try:
            return datetime.fromisoformat(str(value)).strftime("%d.%m.%Y %H:%M")
        except (TypeError, ValueError):
            return str(value or "")

    page_size_row = db.sql('SELECT value FROM "Settings" WHERE key = ?', ['pdf_page_size'])
    context = dict(
        doc=doc,
        title=contract["profile"].title,
        pdf_status=contract["status"],
        pdf_state_notice=contract["notice"],
        pdf_warnings=contract["warnings"],
        company_name=company_info.get("company_name") or company_id,
        company_info=company_info,
        party_label=party_type or "",
        party_name=contract["party_name"] or "",
        party_info=party_info,
        item_info=item_info,
        item_name=item_info.get("item_name") or doc.get("item_code") or "",
        asset_info=asset,
        asset_name=asset.get("asset_name") or doc.get("asset") or "",
        asset_tag=asset.get("asset_tag") or "",
        warehouse_info=warehouse_info,
        warehouse_name=warehouse_info.get("warehouse_name") or doc.get("warehouse") or "",
        period_from=stamp(doc.get("from_datetime")),
        period_to=stamp(doc.get("to_datetime")),
        qty=doc.get("qty"),
        page_size=page_size_row[0]["value"] if page_size_row else "A4",
    )
    return _finish("Reservation", name, context, "reservation.html", layout, blocked)


# Shared record layouts use strict contexts; a misspelled field must fail rather
# than quietly disappear. Deployment overrides can extend these same blocks.
def _render_record_pdf(doctype, name, doc, contract):
    from jinja2 import StrictUndefined
    template = _jinja_env.overlay(undefined=StrictUndefined).get_template('record.html')
    company = contract['company']
    page_size_row = get_db().sql('SELECT value FROM "Settings" WHERE key = ?', ['pdf_page_size'])
    context = dict(
        title=contract['profile'].title, name=name, pdf_status=contract['status'],
        pdf_state_notice=contract['notice'],
        pdf_warnings=contract['warnings'], print_fields=contract['fields'],
        print_tables=contract['tables'], print_labels={}, print_title=contract['profile'].title,
        company_info=company, company_name=company.get('company_name') or doc.get('company') or '',
        company_currency=contract['company_currency'] if doctype in {'Journal Entry', 'Budget', 'Subscription', 'Pricing Rule'} else '',
        party_name=contract['party_name'],
        page_size=page_size_row[0]['value'] if page_size_row else 'A4',
    )
    for provider in _pdf_context_providers:
        # A registered provider may be optional, but required providers must
        # propagate failures (for example a mandatory payment part).
        try:
            extra = provider(doctype, name, context)
            if extra:
                context.update(extra)
        except Exception as exc:
            raise PDFError('PDF context provider failed', code='pdf_context_failed') from exc
    return HTML(string=template.render(**context), base_url=template.filename).write_pdf()
