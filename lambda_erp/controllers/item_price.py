"""
Price List and Item Price — the base-price layer.

Item.standard_rate is a single number per item: one price, every customer,
every currency. That is the floor, not the model. A Price List names a set of
prices in one currency; Item Price rows give an item's rate within a list,
optionally narrowed to one party and a quantity band and a validity window.

Resolution order for a line with no supplied rate, most specific first:

  1. Item Price for (item, list, this party)
  2. Item Price for (item, list)
  3. Item.standard_rate

With no Price List configured anywhere, step 3 is reached immediately and
pricing behaves exactly as it did before this layer existed.

Currency is matched, never converted. A rate means nothing apart from the
currency it is quoted in, and converting at pricing time would make the number
depend on the exchange rate that happened to be live when someone saved the
draft — which `apply_pricing_rules` re-runs on every save, so it would not even
be stable within one document. A customer trading in two currencies gets one
Price List per currency.
"""

import math

from lambda_erp.model import Document
from lambda_erp.utils import flt, getdate, nowdate
from lambda_erp.database import get_db
from lambda_erp import units
from lambda_erp.exceptions import PermissionDenied, ValidationError


def normalize_pricing_number(doc, field, default=0, *, integer=False):
    value = doc.get(field)
    if value is None or (isinstance(value, str) and not value.strip()):
        value = default
    try:
        number = float(value)
    except (TypeError, ValueError):
        raise ValidationError(f"{field} must be a finite number")
    if not math.isfinite(number) or (integer and number != int(number)):
        raise ValidationError(f"{field} must be a finite {'integer' if integer else 'number'}")
    doc._data[field] = int(number) if integer else number


class PriceList(Document):
    DOCTYPE = "Price List"
    CHILD_TABLES = {}
    PREFIX = "PL"
    REQUIRED_FIELDS = ("price_list_name", "currency")
    CONDITIONAL_REQUIREMENTS = (
        'A Price List holds rates in exactly one currency. Resolution requires it to match the document currency; rates are never converted. Use one list per currency.',
        'At least one of Selling or Buying must be enabled.',
    )

    def validate(self):
        for field in ("selling", "buying", "enabled"):
            normalize_pricing_number(self, field, 1 if field == "enabled" else 0, integer=True)
        if not self.price_list_name:
            raise ValidationError("Price List Name is required")
        if not self.currency:
            raise ValidationError("Currency is required")
        if not flt(self._data.get("selling")) and not flt(self._data.get("buying")):
            raise ValidationError("At least one of Selling or Buying must be enabled")


class ItemPrice(Document):
    DOCTYPE = "Item Price"
    CHILD_TABLES = {}
    PREFIX = "IPRICE"
    REQUIRED_FIELDS = ("item_code", "price_list", "rate")
    LINK_FIELDS = {
        'item_code': 'Item',
        'price_list': 'Price List',
        'customer': 'Customer',
        'supplier': 'Supplier',
    }
    CONDITIONAL_REQUIREMENTS = (
        'A row without a customer/supplier is the list price for that item. A row naming a party overrides it for that party only.',
        'min_qty sets a volume break: the highest min_qty at or below the line quantity wins.',
        'per_qty: the rate is the price of this many units (rate 12.50, per_qty 100 = 0.125 each). Default 1. '
        'It is not a pack size: for a carton of 100 give the item an Item Unit and set uom on the price.',
        'A customer may only be set on a selling Price List, a supplier only on a buying one.',
    )

    def validate(self):
        normalize_pricing_number(self, "min_qty")
        normalize_pricing_number(self, "enabled", 1, integer=True)
        if self.get("rate") is not None and self.get("rate") != "":
            normalize_pricing_number(self, "rate")
        if not self.item_code:
            raise ValidationError("Item Code is required")
        if not self.price_list:
            raise ValidationError("Price List is required")
        if flt(self.min_qty) < 0:
            raise ValidationError("Min Qty cannot be negative")
        if flt(self.rate) < 0:
            raise ValidationError("Rate cannot be negative")
        per = self._data.get("per_qty")
        if per in (None, ""):
            self._data["per_qty"] = 1
        else:
            try:
                per = float(per)
            except (TypeError, ValueError):
                raise ValidationError("Per Qty must be a number")
            if not math.isfinite(per) or per <= 0:
                raise ValidationError("Per Qty must be positive")
            self._data["per_qty"] = per
        if self.customer and self.supplier:
            raise ValidationError("An Item Price names either a customer or a supplier, not both")

        db = get_db()
        pl = db.get_value("Price List", self.price_list, ["selling", "buying"])
        if pl:
            if self.customer and not pl.selling:
                raise ValidationError(
                    f"Price List {self.price_list} is not a selling list; it cannot name a customer")
            if self.supplier and not pl.buying:
                raise ValidationError(
                    f"Price List {self.price_list} is not a buying list; it cannot name a supplier")

        if self.valid_from and self.valid_upto:
            if getdate(self.valid_from) > getdate(self.valid_upto):
                raise ValidationError("Valid From cannot be after Valid Upto")


def resolve_price_list(doc, party_type=None, party_field=None):
    """The Price List that applies to this document, or None.

    Party default first, then the company default. A candidate is used only if
    it is enabled, quoted in the document's currency (see the module
    docstring), and marked for the side of the business this document trades
    on — otherwise a purchase document would happily price itself from the
    company's selling list.
    """
    db = get_db()
    currency = doc._data.get("currency")
    side = "buying" if party_type == "Supplier" else "selling"
    candidates = []

    if party_type and party_field:
        party = doc._data.get(party_field)
        if party:
            candidates.append(db.get_value(party_type, party, "default_price_list"))
    company = doc._data.get("company")
    if company:
        candidates.append(db.get_value("Company", company, "default_price_list"))

    for name in candidates:
        if not name:
            continue
        row = db.get_value("Price List", name, ["currency", "enabled", "selling", "buying", "discarded"])
        if not row or not row.enabled or row.discarded:
            continue
        if not row.get(side):
            continue
        if currency and row.currency and row.currency != currency:
            continue
        return name
    return None


def pricing_date(doc):
    """The date prices and rules are looked up for: the document's own
    `pricing_date` when set, else its posting / transaction date, else today.
    A price or rule valid from tomorrow does not apply to a document dated
    today, whenever it is saved."""
    data = doc._data
    return str(data.get("pricing_date") or data.get("posting_date") or data.get("transaction_date") or nowdate())[:10]


def _validity_rank(row):
    """Narrower validity first, then the newer start: (negated width in days,
    start as an ordinal). Open-ended windows are the widest."""
    start, end = row.get("valid_from") or None, row.get("valid_upto") or None
    width = (getdate(end) - getdate(start)).days if start and end else float("inf")
    return (-width, getdate(start).toordinal() if start else 0)


def get_item_price(item_code, price_list, qty=0, party_field=None, party=None,
                   uom=None, date=None):
    """Rate for an item in a price list, or None if the list does not price it."""
    row = find_item_price(item_code, price_list, qty, party_field, party, uom, date)
    return flt(row["rate"]) if row else None


def find_item_price(item_code, price_list, qty=0, party_field=None, party=None,
                    uom=None, date=None):
    """The Item Price row that prices an item in a price list, or None.

    `party_field` is "customer" or "supplier". Among the rows that apply, in
    this order: a row naming this party beats an unnamed list price; a row
    for this unit beats one for any unit; the highest min_qty at or below
    `qty` (volume breaks); the narrower validity window; the newer
    valid_from; the name. The same inputs always give the same row.
    """
    if not price_list or not item_code:
        return None
    db = get_db()
    on = date or nowdate()

    rows = db.sql(
        """
        SELECT * FROM "Item Price"
        WHERE item_code = ?
          AND price_list = ?
          AND COALESCE(enabled, 1) = 1
          AND COALESCE(discarded, 0) = 0
          AND (valid_from IS NULL OR valid_from = '' OR valid_from <= ?)
          AND (valid_upto IS NULL OR valid_upto = '' OR valid_upto >= ?)
          AND (COALESCE(min_qty, 0) = 0 OR COALESCE(min_qty, 0) <= ?)
        """,
        [item_code, price_list, on, on, flt(qty)],
    )
    if not rows:
        return None

    def usable(row):
        # A row naming a different party is not for this document.
        for field in ("customer", "supplier"):
            named = row.get(field)
            if named and not (party_field == field and named == party):
                return False
        # A row quoted per-UOM only applies to that UOM.
        if row.get("uom") and uom and row["uom"] != uom:
            return False
        return True

    rows = [r for r in rows if usable(r)]
    if not rows:
        return None

    def rank(row):
        party_match = 1 if (party_field and row.get(party_field)) else 0
        unit_match = 1 if (uom and row.get("uom") == uom) else 0
        return (party_match, unit_match, flt(row.get("min_qty")), *_validity_rank(row), str(row.get("name")))

    best = dict(max(rows, key=rank))
    # A price quoted per several units (12.50 per 100): `rate` of the row
    # that is returned is the price of ONE unit; `quoted_rate` and `per_qty`
    # keep what the price list says.
    per = flt(best.get("per_qty"))
    if per > 0 and per != 1:
        best["quoted_rate"] = flt(best["rate"])
        best["rate"] = flt(best["rate"]) / per
    return best


# Documents whose stock lines need a warehouse; an invoice only when it moves stock.
WAREHOUSE_DOCUMENTS = {"Quotation", "Sales Order", "Delivery Note", "Purchase Order", "Purchase Receipt"}
STOCK_INVOICES = {"Sales Invoice", "Purchase Invoice", "POS Invoice"}


def _usable_warehouse_conditions(db):
    columns = db._get_table_columns("Warehouse")
    usable = ["COALESCE(is_group, 0) = 0", "COALESCE(disabled, 0) = 0"]
    if "consignment_customer" in columns:
        usable.append("COALESCE(consignment_customer, '') = ''")
    return usable


def default_warehouse(item_code, company):
    """Where a stock line of this item goes when nobody named a warehouse: the
    item's default warehouse (if it belongs to the company), else the company's
    only warehouse. Group, disabled and consignment warehouses never count.
    Sales orders can also resolve remaining lines after unit conversion."""
    db = get_db()
    usable = _usable_warehouse_conditions(db)
    preferred = db.get_value("Item", item_code, "default_warehouse") if "default_warehouse" in db._get_table_columns("Item") else None
    if preferred:
        where, params = ["name = ?", *usable], [preferred]
        if company:
            where.append("company = ?")
            params.append(company)
        rows = db.sql('SELECT name FROM "Warehouse" WHERE ' + " AND ".join(where), params)
        if rows:
            return preferred
    if not company:
        return None
    rows = db.sql('SELECT name FROM "Warehouse" WHERE company = ? AND ' + " AND ".join(usable) + " LIMIT 2", [company])
    return rows[0]["name"] if len(rows) == 1 else None


def set_sales_order_warehouses(doc):
    """After unit conversion, fill gaps only when one warehouse covers the item."""
    from lambda_erp import permissions
    from lambda_erp.stock.reservation import EPSILON, availability_rows

    if doc.docstatus != 0 or not doc.get("company") or permissions.artifact_denied("report", "stock-availability"):
        return
    db = get_db()
    pending, assigned = {}, {}
    for line in doc.get("items"):
        code, warehouse = line.get("item_code"), line.get("warehouse")
        if warehouse:
            key = (code, warehouse)
            assigned[key] = assigned.get(key, 0) + max(0, flt(line.get("qty")))
        elif code:
            pending.setdefault(code, []).append(line)
    if not pending:
        return

    conditions = " AND ".join(_usable_warehouse_conditions(db))
    eligible = {row["name"] for row in db.sql(
        f'SELECT name FROM "Warehouse" WHERE company = ? AND {conditions}', [doc.company])}
    for code, lines in pending.items():
        if not db.get_value("Item", code, "is_stock_item") or any(flt(line.get("qty")) <= 0 for line in lines):
            continue
        required = sum(flt(line["qty"]) for line in lines)
        candidates = []
        for row in permissions.scope_rows("report", "stock-availability", availability_rows(code)):
            if row.warehouse not in eligible or row.available_qty + EPSILON < required + assigned.get((code, row.warehouse), 0):
                continue
            try:
                permissions.require_readable("Warehouse", row.warehouse)
            except PermissionDenied:
                continue
            candidates.append(row.warehouse)
        if len(candidates) == 1:
            for line in lines:
                line["warehouse"] = candidates[0]


def _set_default_warehouse(doc, item, item_code):
    if item.get("warehouse") or doc.docstatus != 0:
        return
    if doc.DOCTYPE not in WAREHOUSE_DOCUMENTS and not (doc.DOCTYPE in STOCK_INVOICES and flt(doc.get("update_stock"))):
        return
    if "warehouse" not in get_db()._get_table_columns(doc.CHILD_TABLES["items"][0]):
        return
    if not get_db().get_value("Item", item_code, "is_stock_item"):
        return
    chosen = default_warehouse(item_code, doc.get("company"))
    if chosen:
        item["warehouse"] = chosen


def set_item_defaults(doc, party_type=None, party_field=None, *, set_description=True):
    """Fill item names, units and unsupplied rates from master data.

    Replaces the near-identical copy each transaction document used to carry.
    Those copies resolved the rate only when `item_name` was absent, so
    supplying a display name silently suppressed pricing and the line fell
    through to 0. Name defaulting still respects that guard; price resolution
    no longer does — a line's rate should not depend on whether the caller
    happened to send a label.
    """
    db = get_db()
    price_list = resolve_price_list(doc, party_type, party_field)
    party = doc._data.get(party_field) if party_field else None
    date = pricing_date(doc)
    stamps = "price_source" in db._get_table_columns(doc.CHILD_TABLES["items"][0]) \
        if "items" in getattr(doc, "CHILD_TABLES", {}) else False

    unit_columns = units.has_unit_columns(doc)

    for position, item in enumerate(doc.get("items") or [], 1):
        item_code = item.get("item_code")
        if not item_code:
            continue
        item_data = db.get_value(
            "Item", item_code,
            ["item_name", "description", "stock_uom", "standard_rate"],
        )
        if not item_data:
            continue
        _set_default_warehouse(doc, item, item_code)

        # A line entered in one of the item's further units (2 Karton) is
        # converted to the stock unit here, before it is priced; see units.py.
        factor = entered_uom = entered_qty = None
        if unit_columns:
            factor = units.pending_factor(item, item_data.stock_uom, f"{doc.DOCTYPE} row {position}")
            if factor:
                entered_uom = str(item.get("uom")).strip()
                entered_qty = units.convert_line(item, item_data.stock_uom, factor)

        if not item.get("item_name"):
            item["item_name"] = item_data.item_name
            if set_description:
                item["description"] = item.get("description") or item_data.description
            item["uom"] = item.get("uom") or item_data.stock_uom

        if item.get("rate") is None and item.get("price_list_rate") is None:
            # A price quoted for the entered unit (290.00 per Karton) comes
            # first and is taken per stock unit; else the price per stock
            # unit, with volume breaks counted in stock units.
            row = unit_row = None
            if factor:
                unit_row = find_item_price(
                    item_code, price_list, qty=entered_qty,
                    party_field=party_field, party=party, uom=entered_uom, date=date)
                if unit_row is not None and unit_row.get("uom") != entered_uom:
                    unit_row = None
                row = unit_row
            if row is None:
                row = find_item_price(
                    item_code, price_list,
                    qty=flt(item.get("qty", 0)),
                    party_field=party_field, party=party,
                    uom=item.get("uom") or item_data.stock_uom,
                    date=date,
                )
            if unit_row is not None:
                row["rate"] = flt(row["rate"]) / factor
            # Where the base price came from is kept on the line
            # (price_source / price_reference), see price_resolution.py.
            if row is None:
                item["rate"] = flt(item_data.standard_rate)
                source, reference = ("Standard Rate" if flt(item_data.standard_rate) else "None"), None
            else:
                item["price_list_rate"] = flt(row["rate"])
                item["rate"] = flt(row["rate"])
                source, reference = "Item Price", row["name"]
            if stamps:
                item["price_source"], item["price_reference"] = source, reference
            from lambda_erp.controllers import price_resolution
            price_resolution.trace_base(item, source, reference, price_list, row)

        if unit_columns:
            units.stamp_order_qty(item)
