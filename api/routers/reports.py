"""Reporting endpoints: Trial Balance, General Ledger, Stock Balance, P&L, Balance Sheet, Aging."""

from datetime import date

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from lambda_erp.database import get_db
from lambda_erp.utils import flt, nowdate
from lambda_erp.controllers.currency import get_exchange_rate
from api.auth import require_role
from lambda_erp import permissions

router = APIRouter(prefix="/reports", tags=["reports"], dependencies=[Depends(require_role("viewer"))])


def _scale_amounts(obj, rate):
    """Recursively multiply every numeric amount by `rate` (booleans/strings
    left alone). Safe for the financial statements, where every number is money."""
    if isinstance(obj, bool):
        return obj
    if isinstance(obj, (int, float)):
        return flt(obj * rate, 2)
    if isinstance(obj, dict):
        return {k: _scale_amounts(v, rate) for k, v in obj.items()}
    if isinstance(obj, list):
        return [_scale_amounts(v, rate) for v in obj]
    return obj


def _present(db, report, company, presentation_currency, rate_date):
    """Re-express a base-currency report in a presentation currency for display
    only (a convenience translation at a single closing rate). The stored ledger
    is never changed. A trial balance still balances since every line scales by
    the same rate."""
    base_ccy = (db.get_value("Company", company, "default_currency") if company else None) or "USD"
    if not presentation_currency or presentation_currency == base_ccy:
        report["base_currency"] = base_ccy
        report["presentation_currency"] = base_ccy
        report["presentation_rate"] = 1.0
        return report
    rate = get_exchange_rate(base_ccy, presentation_currency, rate_date or nowdate())
    presented = _scale_amounts(report, rate)
    presented["base_currency"] = base_ccy
    presented["presentation_currency"] = presentation_currency
    presented["presentation_rate"] = flt(rate, 6)
    return presented


def _trial_balance(db, company=None, from_date=None, to_date=None):
    permissions.require_artifact("report", "trial-balance")
    filters = {"is_group": 0}
    if company:
        filters["company"] = company
    accounts = db.get_all(
        "Account", filters=filters,
        fields=["name", "account_name", "root_type", "report_type"],
        order_by="root_type, name",
    )

    date_clause = ""
    params = []
    if from_date:
        date_clause += " AND posting_date >= ?"
        params.append(from_date)
    if to_date:
        date_clause += " AND posting_date <= ?"
        params.append(to_date)
    if company:
        date_clause += " AND company = ?"
        params.append(company)

    gl_data = db.sql(
        f"""SELECT account,
                   COALESCE(SUM(debit), 0) as total_debit,
                   COALESCE(SUM(credit), 0) as total_credit
            FROM "GL Entry"
            WHERE is_cancelled = 0 {date_clause}
            GROUP BY account""",
        params,
    )
    gl_map = {row["account"]: row for row in gl_data}

    rows = []
    total_debit = 0
    total_credit = 0
    for acc in accounts:
        gl = gl_map.get(acc["name"])
        if not gl:
            continue
        debit = flt(gl["total_debit"], 2)
        credit = flt(gl["total_credit"], 2)
        if not debit and not credit:
            continue
        balance = flt(debit - credit, 2)
        rows.append({
            "account": acc["name"],
            "account_name": acc["account_name"],
            "root_type": acc["root_type"],
            "report_type": acc["report_type"],
            "debit": debit,
            "credit": credit,
            "balance": balance,
        })
        total_debit += debit
        total_credit += credit

    return {
        "rows": rows,
        "total_debit": flt(total_debit, 2),
        "total_credit": flt(total_credit, 2),
        "difference": flt(total_debit - total_credit, 2),
    }


@router.get("/trial-balance")
def trial_balance(
    company: str | None = None,
    from_date: str | None = None,
    to_date: str | None = None,
    presentation_currency: str | None = None,
):
    db = get_db()
    return _present(db, _trial_balance(db, company, from_date, to_date),
                    company, presentation_currency, to_date)


def _chart_of_accounts(db, company=None, from_date=None, to_date=None,
                       include_disabled=False):
    """Chart of accounts (groups and zero-balance ones included) with period
    balances — the tree the GUI renders. Disabled accounts are hidden by default
    (``include_disabled=True`` to show them); balances still roll up over every
    descendant (incl. disabled), and a disabled group with an enabled descendant
    is kept so no active account is orphaned.

    Balance semantics follow standard presentation:
      - Balance Sheet accounts: CLOSING balance as of ``to_date`` (all postings
        up to and including it; ``from_date`` is ignored for them).
      - P&L accounts: movement WITHIN [from_date, to_date].
    Values are natural-signed per root_type (Asset/Expense: debit − credit;
    Liability/Equity/Income: credit − debit) so revenue reads positive.
    Group accounts roll up every descendant's balance (plus any postings of
    their own, though entries normally land on leaves).
    """
    permissions.require_artifact("report", "chart-of-accounts")
    acc_filters = {}
    if company:
        acc_filters["company"] = company
    accounts = db.get_all(
        "Account", filters=acc_filters,
        fields=["name", "account_name", "parent_account", "root_type",
                "report_type", "account_type", "is_group", "disabled"],
        order_by="name",
    )

    def _movement(where_extra, params_extra):
        clause = "is_cancelled = 0" + where_extra
        params = list(params_extra)
        if company:
            clause += " AND company = ?"
            params.append(company)
        found = db.sql(
            f"""SELECT account,
                       COALESCE(SUM(debit), 0) AS d,
                       COALESCE(SUM(credit), 0) AS c
                FROM "GL Entry" WHERE {clause} GROUP BY account""",
            params,
        )
        return {r["account"]: (flt(r["d"], 2), flt(r["c"], 2)) for r in found}

    bs_where, bs_params = "", []
    if to_date:
        bs_where, bs_params = " AND posting_date <= ?", [to_date]
    bs_map = _movement(bs_where, bs_params)

    if from_date or to_date:
        pl_where, pl_params = "", []
        if from_date:
            pl_where += " AND posting_date >= ?"
            pl_params.append(from_date)
        if to_date:
            pl_where += " AND posting_date <= ?"
            pl_params.append(to_date)
        pl_map = _movement(pl_where, pl_params)
    else:
        pl_map = bs_map

    rows = []
    by_name = {}
    for acc in accounts:
        is_pl = acc.get("report_type") == "Profit and Loss"
        d, c = (pl_map if is_pl else bs_map).get(acc["name"], (0.0, 0.0))
        if acc.get("root_type") in ("Liability", "Equity", "Income"):
            natural = c - d
        else:
            natural = d - c
        row = {
            "name": acc["name"],
            "account_name": acc.get("account_name"),
            "parent_account": acc.get("parent_account") or None,
            "root_type": acc.get("root_type"),
            "account_type": acc.get("account_type"),
            "is_group": bool(acc.get("is_group")),
            "disabled": bool(acc.get("disabled")),
            "balance": flt(natural, 2),
            "has_entries": bool(d or c),
        }
        rows.append(row)
        by_name[row["name"]] = row

    # Roll every account's own balance up its ancestor chain so group rows
    # show subtree totals.
    subtree_extra = {r["name"]: 0.0 for r in rows}
    for row in rows:
        parent = row["parent_account"]
        while parent and parent in by_name:
            subtree_extra[parent] += row["balance"]
            parent = by_name[parent]["parent_account"]
    for row in rows:
        if row["is_group"]:
            row["balance"] = flt(row["balance"] + subtree_extra[row["name"]], 2)
            row["has_entries"] = row["has_entries"] or bool(subtree_extra[row["name"]])

    # Hide disabled accounts by default, but keep any disabled ancestor of an
    # enabled account so the enabled one isn't orphaned in the rendered tree.
    if not include_disabled:
        keep = set()
        for row in rows:
            if not row["disabled"]:
                keep.add(row["name"])
                parent = row["parent_account"]
                while parent and parent in by_name and parent not in keep:
                    keep.add(parent)
                    parent = by_name[parent]["parent_account"]
        rows = [r for r in rows if r["name"] in keep]

    return {"accounts": rows, "from_date": from_date, "to_date": to_date}


@router.get("/chart-of-accounts")
def chart_of_accounts(
    company: str | None = None,
    from_date: str | None = None,
    to_date: str | None = None,
    presentation_currency: str | None = None,
    include_disabled: bool = False,
):
    db = get_db()
    return _present(
        db,
        _chart_of_accounts(db, company, from_date, to_date,
                           include_disabled=include_disabled),
        company, presentation_currency, to_date)


def _general_ledger(db, filters=None):
    permissions.require_artifact("report", "general-ledger")
    filters = filters or {}
    where = ["is_cancelled = 0"]
    params = []

    if filters.get("account"):
        where.append("account = ?")
        params.append(filters["account"])
    if filters.get("party"):
        where.append("party = ?")
        params.append(filters["party"])
    if filters.get("voucher_type"):
        where.append("voucher_type = ?")
        params.append(filters["voucher_type"])
    if filters.get("from_date"):
        where.append("posting_date >= ?")
        params.append(filters["from_date"])
    if filters.get("to_date"):
        where.append("posting_date <= ?")
        params.append(filters["to_date"])
    if filters.get("company"):
        where.append("company = ?")
        params.append(filters["company"])

    limit = int(filters.get("limit", 200))
    offset = int(filters.get("offset", 0))
    where_str = " AND ".join(where)

    # Total count for pagination controls.
    total = db.sql(
        f'SELECT COUNT(*) AS n FROM "GL Entry" WHERE {where_str}',
        params,
    )[0]["n"]

    # Running balance must still be correct on page N: sum the net of every
    # row that precedes this page's first row, then accumulate within the
    # page. Sub-select avoids pulling the whole ledger into memory.
    opening_balance = 0
    if offset > 0:
        opening_rows = db.sql(
            f"""SELECT COALESCE(SUM(debit - credit), 0) AS opening
                FROM (
                    SELECT debit, credit FROM "GL Entry"
                    WHERE {where_str}
                    ORDER BY posting_date, name
                    LIMIT ?
                )""",
            params + [offset],
        )
        opening_balance = flt(opening_rows[0]["opening"]) if opening_rows else 0

    rows = db.sql(
        f"""SELECT posting_date, account, party_type, party,
                   debit, credit, voucher_type, voucher_no, remarks
            FROM "GL Entry"
            WHERE {where_str}
            ORDER BY posting_date, name
            LIMIT ? OFFSET ?""",
        params + [limit, offset],
    )

    balance = opening_balance
    result = []
    for row in rows:
        balance += flt(row["debit"]) - flt(row["credit"])
        entry = dict(row)
        entry["balance"] = flt(balance, 2)
        result.append(entry)

    return {
        "rows": result,
        "total": int(total or 0),
        "limit": limit,
        "offset": offset,
        "opening_balance": flt(opening_balance, 2),
    }


@router.get("/general-ledger")
def general_ledger(
    account: str | None = None,
    party: str | None = None,
    voucher_type: str | None = None,
    from_date: str | None = None,
    to_date: str | None = None,
    company: str | None = None,
    limit: int = Query(default=50, le=500),
    offset: int = Query(default=0, ge=0),
):
    filters = {}
    if account: filters["account"] = account
    if party: filters["party"] = party
    if voucher_type: filters["voucher_type"] = voucher_type
    if from_date: filters["from_date"] = from_date
    if to_date: filters["to_date"] = to_date
    if company: filters["company"] = company
    filters["limit"] = limit
    filters["offset"] = offset
    return _general_ledger(get_db(), filters)


def _stock_balance(db, item_code=None, warehouse=None):
    permissions.require_artifact("report", "stock-balance")
    filters = {}
    if item_code:
        filters["item_code"] = item_code
    if warehouse:
        filters["warehouse"] = warehouse

    bins = db.get_all(
        "Bin",
        filters=filters if filters else None,
        fields=["item_code", "warehouse", "actual_qty", "ordered_qty",
                "reserved_qty", "valuation_rate", "stock_value"],
    )

    result = []
    for b in bins:
        item_name = db.get_value("Item", b["item_code"], "item_name") or b["item_code"]
        entry = dict(b)
        entry["item_name"] = item_name
        result.append(entry)

    return {"rows": permissions.redact_rows("report", "stock-balance", result)}


@router.get("/stock-balance")
def stock_balance(
    item_code: str | None = None,
    warehouse: str | None = None,
):
    return _stock_balance(get_db(), item_code, warehouse)


def _stock_detail_where(item_code=None, warehouse=None, batch_no=None, item_prefix=None, expiring_before=None,
                        include_empty=False, location=None, item_group=None, expiring_after=None,
                        consignment_customer=None, consignment=None, search=None):
    where, params = [], []
    if consignment is not None:
        where.append("COALESCE(w.consignment_customer, '') " + ("<> ''" if consignment else "= ''"))
    for column, value in (("d.item_code", item_code), ("d.warehouse", warehouse), ("d.batch_no", batch_no),
                          ("d.location", location), ("i.item_group", item_group),
                          ("w.consignment_customer", consignment_customer)):
        if value:
            where.append(f"{column} = ?")
            params.append(value)
    if item_prefix:
        where.append("d.item_code LIKE ?")
        params.append(item_prefix.replace("%", "") + "%")
    if search:
        term = f"%{search.strip().lower()}%"
        where.append(
            "(LOWER(d.item_code) LIKE ? OR LOWER(COALESCE(i.item_name, '')) LIKE ? "
            "OR LOWER(d.warehouse) LIKE ? OR LOWER(COALESCE(w.warehouse_name, '')) LIKE ? "
            "OR LOWER(COALESCE(w.consignment_customer, '')) LIKE ? "
            "OR LOWER(COALESCE(c.customer_name, '')) LIKE ? "
            "OR LOWER(COALESCE(d.location, '')) LIKE ? OR LOWER(COALESCE(d.batch_no, '')) LIKE ?)"
        )
        params.extend([term] * 8)
    if expiring_before:
        where.append("b.expiry_date IS NOT NULL AND b.expiry_date <= ?")
        params.append(expiring_before)
    if expiring_after:
        where.append("b.expiry_date IS NOT NULL AND b.expiry_date >= ?")
        params.append(expiring_after)
    if not include_empty:
        where.append("d.actual_qty <> 0")
    return where, params


_STOCK_DETAIL_FROM = (
    'FROM "Stock Balance Detail" d '
    'LEFT JOIN "Item" i ON i.name = d.item_code '
    'LEFT JOIN "Warehouse" w ON w.name = d.warehouse '
    'LEFT JOIN "Customer" c ON c.name = w.consignment_customer '
    'LEFT JOIN "Batch" b ON b.item_code = d.item_code AND b.batch_no = d.batch_no ')


def _batch_stock(db, item_code=None, warehouse=None, batch_no=None, item_prefix=None,
                 expiring_before=None, include_empty=False):
    """Stock per item x warehouse x batch with the batch's expiry date, added
    up over the warehouse's storage locations (stock-detail shows those).

    `batch_no` is the label as printed on the goods: the same label can exist
    on several items, so it can return several rows. Stock of a tracked item
    that has no batch yet appears with an empty batch_no."""
    permissions.require_artifact("report", "batch-stock")
    where, params = _stock_detail_where(item_code, warehouse, batch_no, item_prefix, expiring_before, True)
    if not batch_no:
        # Untracked items have no batches to show; their stock is in stock-balance.
        where.append("(d.batch_no <> '' OR COALESCE(i.has_batch_no, 0) = 1)")
    rows = db.sql(
        'SELECT d.item_code, i.item_name, d.warehouse, d.batch_no, b.name AS batch, b.expiry_date, '
        'COALESCE(b.disabled, 0) AS batch_disabled, SUM(d.actual_qty) AS actual_qty '
        + _STOCK_DETAIL_FROM
        + (f"WHERE {' AND '.join(where)} " if where else "")
        + 'GROUP BY d.item_code, i.item_name, d.warehouse, d.batch_no, b.name, b.expiry_date, b.disabled '
        + ('' if include_empty else 'HAVING SUM(d.actual_qty) <> 0 ')
        + 'ORDER BY d.item_code, b.expiry_date, d.batch_no, d.warehouse', params)
    return {"rows": permissions.scope_rows(
        "report", "batch-stock", [{**dict(row), "actual_qty": flt(row["actual_qty"])} for row in rows])}


def _stock_detail(db, item_code=None, warehouse=None, location=None, batch_no=None, item_prefix=None,
                  item_group=None, expiring_before=None, expiring_after=None, include_empty=False,
                  consignment_customer=None, consignment=None, search=None):
    """Where stock is, in one view: item, warehouse, the customer it lies
    with (consignment), storage location, batch, expiry date, blocked status,
    serial numbers (for serial-tracked items) and quantity.
    Every stock item appears, with an empty batch_no or location where it has
    none. `consignment_customer` shows one customer's consignment stock;
    `consignment` true / false shows only consignment or only own warehouses."""
    permissions.require_artifact("report", "stock-detail")
    where, params = _stock_detail_where(item_code, warehouse, batch_no, item_prefix, expiring_before,
                                        include_empty, location, item_group, expiring_after,
                                        consignment_customer, consignment, search)
    rows = db.sql(
        'SELECT d.item_code, i.item_name, i.item_group, i.stock_uom, '
        'COALESCE(i.has_serial_no, 0) AS has_serial_no, '
        'd.warehouse, w.warehouse_name, w.consignment_customer, c.customer_name AS consignment_customer_name, '
        'd.location, d.batch_no, b.name AS batch, b.expiry_date, '
        'COALESCE(b.blocked, 0) AS batch_blocked, b.blocked_reason, d.actual_qty '
        + _STOCK_DETAIL_FROM
        + (f"WHERE {' AND '.join(where)} " if where else "")
        + 'ORDER BY d.item_code, d.warehouse, d.location, b.expiry_date, d.batch_no', params)
    rows = permissions.scope_rows(
        "report", "stock-detail",
        [{**dict(row),
          "actual_qty": flt(row["actual_qty"]),
          "batch_blocked": int(flt(row.get("batch_blocked"))),
          "has_serial_no": int(flt(row.get("has_serial_no"))),
          "serial_nos": []}
         for row in rows])

    # Attach in-stock serial numbers in a single batched query for serial-tracked items.
    serial_items = sorted({r["item_code"] for r in rows if r.get("has_serial_no")})
    if serial_items and db._get_table_columns("Serial No"):
        placeholders = ", ".join("?" for _ in serial_items)
        serial_rows = db.sql(
            f'SELECT item_code, warehouse, COALESCE(location, \'\') AS location, '
            f'COALESCE(batch_no, \'\') AS batch_no, serial_no '
            f'FROM "Serial No" WHERE item_code IN ({placeholders}) '
            f'AND warehouse IS NOT NULL AND warehouse <> \'\' ORDER BY serial_no',
            serial_items,
        )
        by_slot: dict[tuple[str, str, str, str], list[str]] = {}
        for s in serial_rows:
            slot = (s["item_code"], s["warehouse"], s["location"] or "", s["batch_no"] or "")
            by_slot.setdefault(slot, []).append(s["serial_no"])
        for row in rows:
            if row.get("has_serial_no"):
                slot = (row["item_code"], row["warehouse"], row.get("location") or "", row.get("batch_no") or "")
                row["serial_nos"] = by_slot.get(slot, [])

    # Compute summary totals across the scoped rows + open reservations for those (item, warehouse) pairs.
    today = nowdate()
    total_qty = own_qty = consignment_qty = expired_qty = blocked_qty = 0.0
    pairs: set[tuple[str, str]] = set()
    for row in rows:
        qty = flt(row["actual_qty"])
        total_qty += qty
        if row.get("consignment_customer"):
            consignment_qty += qty
        else:
            own_qty += qty
        if row.get("batch_blocked"):
            blocked_qty += qty
        elif row.get("expiry_date") and str(row["expiry_date"])[:10] < today:
            expired_qty += qty
        pairs.add((row["item_code"], row["warehouse"]))

    reserved_qty = 0.0
    if pairs and db._get_table_columns("Stock Reservation"):
        from lambda_erp.stock.reservation import _OPEN_FROM, _OPEN_QTY
        item_codes = sorted({ic for ic, _ in pairs})
        placeholders = ", ".join("?" for _ in item_codes)
        res_rows = db.sql(
            f'SELECT r.item_code, r.warehouse, SUM({_OPEN_QTY}) AS qty {_OPEN_FROM}'
            f'AND r.item_code IN ({placeholders}) GROUP BY r.item_code, r.warehouse',
            item_codes,
        )
        for rr in res_rows:
            if (rr["item_code"], rr["warehouse"]) in pairs:
                reserved_qty += flt(rr["qty"])

    summary = {
        "total_qty": round(total_qty, 6),
        "own_qty": round(own_qty, 6),
        "consignment_qty": round(consignment_qty, 6),
        "expired_qty": round(expired_qty, 6),
        "blocked_qty": round(blocked_qty, 6),
        "reserved_qty": round(reserved_qty, 6),
        "available_qty": round(max(0.0, total_qty - blocked_qty - expired_qty - reserved_qty), 6),
    }

    # A deployment adds its own values per row here (a batch attribute, say);
    # the rows are already limited to what the caller may see.
    from lambda_erp.hooks import run_hooks
    run_hooks("Report:stock-detail", rows)
    return {"rows": rows, "summary": summary}


def _stock_availability(db, item_code=None, warehouse=None, item_prefix=None):
    """Per item and warehouse: in stock, blocked (expired or blocked
    batches), reserved (open reservations) and available = the rest. Also
    what customers have ordered and not yet received, and what is on order
    from suppliers."""
    permissions.require_artifact("report", "stock-availability")
    from lambda_erp.stock.reservation import availability_rows
    rows = []
    for row in permissions.scope_rows("report", "stock-availability",
                                      list(availability_rows(item_code, warehouse, item_prefix))):
        plan = db.get_value("Bin", {"item_code": row.item_code, "warehouse": row.warehouse},
                            ["reserved_qty", "ordered_qty"]) or {}
        rows.append({**row, "item_name": db.get_value("Item", row.item_code, "item_name") or row.item_code,
                     "open_sales_order_qty": flt(plan.get("reserved_qty")),
                     "on_purchase_order_qty": flt(plan.get("ordered_qty"))})
    return {"rows": rows}


@router.get("/stock-availability")
def stock_availability(
    item_code: str | None = None,
    warehouse: str | None = None,
    item_prefix: str | None = None,
):
    return _stock_availability(get_db(), item_code, warehouse, item_prefix)


def _sales_backlog(db, customer=None, item_code=None, warehouse=None, sales_order=None, item_prefix=None,
                   only_deliverable=False):
    """Open sales order lines: ordered, delivered, returned, billed, open,
    reserved, what can be delivered now, and what is on purchase order with
    its expected date."""
    permissions.require_artifact("report", "sales-backlog")
    permissions.require("Sales Order", "read")
    from lambda_erp.backlog import sales_backlog
    # Purchase orders behind a shortage are shown to those who may read them.
    return {"rows": permissions.scope_rows("report", "sales-backlog", sales_backlog(
        customer, item_code, warehouse, sales_order, item_prefix, only_deliverable,
        with_purchase_orders=permissions.can("Purchase Order", "read")))}


@router.get("/sales-backlog")
def sales_backlog_report(
    customer: str | None = None,
    item_code: str | None = None,
    warehouse: str | None = None,
    sales_order: str | None = None,
    item_prefix: str | None = None,
    only_deliverable: bool = False,
):
    return _sales_backlog(get_db(), customer, item_code, warehouse, sales_order, item_prefix, only_deliverable)


def _purchase_backlog(db, supplier=None, item_code=None, warehouse=None, overdue_only=False):
    """Open purchase order lines with the supplier's confirmed date and
    whether they are overdue. Quantities and dates only, no prices."""
    permissions.require_artifact("report", "purchase-backlog")
    permissions.require("Purchase Order", "read")
    from lambda_erp.backlog import purchase_backlog
    return {"rows": permissions.scope_rows(
        "report", "purchase-backlog", purchase_backlog(supplier, item_code, warehouse, overdue_only))}


@router.get("/purchase-backlog")
def purchase_backlog_report(
    supplier: str | None = None,
    item_code: str | None = None,
    warehouse: str | None = None,
    overdue_only: bool = False,
):
    return _purchase_backlog(get_db(), supplier, item_code, warehouse, overdue_only)


def _unbilled_deliveries(db, customer=None, company=None, from_date=None, to_date=None, delivery_note=None,
                         billing_cycle=None):
    """Delivered and not yet invoiced, per delivery note line: what a
    collective (monthly) invoice would bill. Selling prices only."""
    permissions.require_artifact("report", "unbilled-deliveries")
    permissions.require("Delivery Note", "read")
    from lambda_erp.stock.delivery_note import unbilled_delivery_lines
    rows = unbilled_delivery_lines(customer, company=company, from_date=from_date, to_date=to_date,
                                   delivery_notes=[delivery_note] if delivery_note else None,
                                   billing_cycle=billing_cycle)
    return {"rows": permissions.scope_rows("report", "unbilled-deliveries", rows)}


@router.get("/unbilled-deliveries")
def unbilled_deliveries_report(
    customer: str | None = None,
    company: str | None = None,
    from_date: str | None = None,
    to_date: str | None = None,
    delivery_note: str | None = None,
    billing_cycle: str | None = None,
):
    return _unbilled_deliveries(get_db(), customer, company, from_date, to_date, delivery_note, billing_cycle)


@router.get("/stock-detail")
def stock_detail(
    item_code: str | None = None,
    warehouse: str | None = None,
    location: str | None = None,
    batch_no: str | None = None,
    item_prefix: str | None = None,
    item_group: str | None = None,
    expiring_before: str | None = None,
    expiring_after: str | None = None,
    include_empty: bool = False,
    consignment_customer: str | None = None,
    consignment: bool | None = None,
    search: str | None = None,
):
    return _stock_detail(get_db(), item_code, warehouse, location, batch_no, item_prefix, item_group,
                         expiring_before, expiring_after, include_empty, consignment_customer, consignment,
                         search)


@router.get("/batch-stock")
def batch_stock(
    item_code: str | None = None,
    warehouse: str | None = None,
    batch_no: str | None = None,
    item_prefix: str | None = None,
    expiring_before: str | None = None,
    include_empty: bool = False,
):
    return _batch_stock(get_db(), item_code, warehouse, batch_no, item_prefix, expiring_before, include_empty)


_BATCH_PARTY = {
    "Delivery Note": ("customer", "Customer"), "Sales Invoice": ("customer", "Customer"),
    "POS Invoice": ("customer", "Customer"), "Purchase Receipt": ("supplier", "Supplier"),
    "Purchase Invoice": ("supplier", "Supplier"),
}


def _batch_movements(db, batch_no=None, item_code=None, warehouse=None):
    """Every stock movement of a batch, oldest first, with its document, line
    and the customer or supplier of that document: where a batch came from
    and who received it. `batch_no` alone can match several items."""
    permissions.require_artifact("report", "batch-movements")
    if not batch_no:
        raise HTTPException(status_code=422, detail="batch_no is required")
    where, params = ["s.batch_no = ?"], [batch_no]
    for column, value in (("s.item_code", item_code), ("s.warehouse", warehouse)):
        if value:
            where.append(f"{column} = ?")
            params.append(value)
    rows = db.sql(
        'SELECT s.name, s.posting_date, s.item_code, s.warehouse, s.location, s.batch_no, s.actual_qty, '
        's.voucher_type, s.voucher_no, s.voucher_detail_no '
        f'FROM "Stock Ledger Entry" s WHERE {" AND ".join(where)} '
        'ORDER BY s.posting_date, s.creation, s.name', params)
    parties = {}
    result = []
    for row in rows:
        entry = {**dict(row), "actual_qty": flt(row["actual_qty"]), "party_type": None, "party": None}
        field = _BATCH_PARTY.get(row["voucher_type"])
        if field:
            key = (row["voucher_type"], row["voucher_no"])
            if key not in parties:
                parties[key] = db.get_value(row["voucher_type"], row["voucher_no"], field[0])
            entry["party_type"], entry["party"] = field[1], parties[key]
        result.append(entry)
    return {"rows": result}


def _batch_recipients(db, batch_no=None, item_code=None):
    """Who has a batch: one row per customer it was delivered to (delivered,
    returned and what they still have of it), where the rest lies now
    (`in_stock`, with the customer for consignment stock) and which suppliers
    it came from (`suppliers`). The first thing a recall needs."""
    permissions.require_artifact("report", "batch-recipients")
    if not batch_no:
        raise HTTPException(status_code=422, detail="batch_no is required")
    where, params = ["s.batch_no = ?"], [batch_no]
    if item_code:
        where.append("s.item_code = ?")
        params.append(item_code)
    rows = db.sql(
        'SELECT s.item_code, s.posting_date, s.actual_qty, s.voucher_type, s.voucher_no '
        f'FROM "Stock Ledger Entry" s WHERE {" AND ".join(where)} ORDER BY s.posting_date, s.creation, s.name', params)
    parties, recipients, suppliers = {}, {}, {}
    for row in rows:
        field = _BATCH_PARTY.get(row["voucher_type"])
        if not field:
            continue
        key = (row["voucher_type"], row["voucher_no"])
        if key not in parties:
            parties[key] = db.get_value(row["voucher_type"], row["voucher_no"], field[0])
        party, qty = parties[key], flt(row["actual_qty"])
        if not party:
            continue
        target = recipients if field[1] == "Customer" else suppliers
        entry = target.setdefault((row["item_code"], party), {
            "item_code": row["item_code"], field[0]: party, "out_qty": 0.0, "in_qty": 0.0,
            "first_date": row["posting_date"], "last_date": row["posting_date"], "documents": []})
        if qty < 0:
            entry["out_qty"] += -qty
        else:
            entry["in_qty"] += qty
        entry["last_date"] = row["posting_date"]
        if row["voucher_no"] not in entry["documents"]:
            entry["documents"].append(row["voucher_no"])

    def named(table, field, party):
        return db.get_value(table, party, field) or party

    delivered = [{
        "item_code": e["item_code"], "customer": e["customer"],
        "customer_name": named("Customer", "customer_name", e["customer"]),
        "delivered_qty": e["out_qty"], "returned_qty": e["in_qty"], "net_qty": e["out_qty"] - e["in_qty"],
        "first_date": e["first_date"], "last_date": e["last_date"], "documents": e["documents"]}
        for e in recipients.values()]
    delivered.sort(key=lambda r: (r["item_code"], -r["net_qty"], r["customer"]))
    result = {"rows": delivered}
    stock_where, stock_params = ["d.batch_no = ?", "d.actual_qty <> 0"], [batch_no]
    if item_code:
        stock_where.append("d.item_code = ?")
        stock_params.append(item_code)
    result["in_stock"] = [{**dict(r), "actual_qty": flt(r["actual_qty"])} for r in db.sql(
        'SELECT d.item_code, d.warehouse, w.consignment_customer, d.location, d.actual_qty '
        'FROM "Stock Balance Detail" d LEFT JOIN "Warehouse" w ON w.name = d.warehouse '
        f'WHERE {" AND ".join(stock_where)} ORDER BY d.item_code, d.warehouse, d.location', stock_params)]
    if permissions.can("Supplier", "read"):
        result["suppliers"] = [{
            "item_code": e["item_code"], "supplier": e["supplier"],
            "supplier_name": named("Supplier", "supplier_name", e["supplier"]),
            "received_qty": e["in_qty"], "returned_qty": e["out_qty"], "documents": e["documents"]}
            for e in suppliers.values()]
    return result


@router.get("/batch-recipients")
def batch_recipients(batch_no: str, item_code: str | None = None):
    return _batch_recipients(get_db(), batch_no, item_code)


def _batch_changes(db, batch_no=None, item_code=None):
    """The recorded changes of a batch's expiry date and block: what it was,
    what it became, who changed it and when."""
    permissions.require_artifact("report", "batch-changes")
    where, params = [], []
    for column, value in (("batch_no", batch_no), ("item_code", item_code)):
        if value:
            where.append(f"{column} = ?")
            params.append(value)
    if not where:
        raise HTTPException(status_code=422, detail="batch_no or item_code is required")
    rows = db.sql(
        'SELECT batch, item_code, batch_no, field, old_value, new_value, changed_by, changed_at, source '
        f'FROM "Batch Change" WHERE {" AND ".join(where)} ORDER BY changed_at, name', params)
    return {"rows": [dict(row) for row in rows]}


@router.get("/batch-changes")
def batch_changes(batch_no: str | None = None, item_code: str | None = None):
    return _batch_changes(get_db(), batch_no, item_code)


def _serial_trace(db, serial_no=None, item_code=None):
    """Where a serial-numbered unit is and everything that happened to it,
    with documents and the customer or supplier. A number alone can belong
    to several items: one row per item."""
    permissions.require_artifact("report", "serial-trace")
    if not serial_no:
        raise HTTPException(status_code=422, detail="serial_no is required")
    from lambda_erp.stock.serial import serial_trace
    return {"rows": serial_trace(serial_no, item_code)}


@router.get("/serial-trace")
def serial_trace_report(serial_no: str, item_code: str | None = None):
    return _serial_trace(get_db(), serial_no, item_code)


@router.get("/batch-movements")
def batch_movements(
    batch_no: str,
    item_code: str | None = None,
    warehouse: str | None = None,
):
    return _batch_movements(get_db(), batch_no, item_code, warehouse)


def _dashboard_summary(db, company=None):
    """Compute dashboard summary metrics."""
    permissions.require_artifact("report", "dashboard-summary")

    company_filter = ""
    params = []
    if company:
        company_filter = " AND company = ?"
        params.append(company)

    # Amounts are summed in base currency: each invoice's document-currency
    # figure is scaled by its own (historical) conversion_rate, so foreign
    # invoices aren't added in as if they were base-currency amounts.

    # Total revenue (submitted sales invoices)
    revenue = db.sql(
        f'SELECT COALESCE(SUM(grand_total * COALESCE(conversion_rate, 1)), 0) as total '
        f'FROM "Sales Invoice" WHERE docstatus = 1{company_filter}',
        params,
    )

    # Outstanding receivable
    receivable = db.sql(
        f'SELECT COALESCE(SUM(outstanding_amount * COALESCE(conversion_rate, 1)), 0) as total '
        f'FROM "Sales Invoice" WHERE docstatus = 1 AND outstanding_amount > 0{company_filter}',
        params,
    )

    # Outstanding payable
    payable = db.sql(
        f'SELECT COALESCE(SUM(outstanding_amount * COALESCE(conversion_rate, 1)), 0) as total '
        f'FROM "Purchase Invoice" WHERE docstatus = 1 AND outstanding_amount > 0{company_filter}',
        params,
    )

    # Total stock value
    stock_value = db.sql(
        'SELECT COALESCE(SUM(stock_value), 0) as total FROM "Bin"', [],
    )

    # Recent documents (last 10 across key types)
    recent = []
    for doctype in ["Sales Invoice", "Purchase Invoice", "Payment Entry", "Sales Order", "Quotation"]:
        docs = db.get_all(
            doctype,
            fields=["name", "status", "docstatus", "creation"],
            # Undated rows last: Postgres puts NULLs first in DESC order, so
            # an imported record without a creation time would crowd out the
            # genuinely recent ones.
            order_by="creation IS NULL, creation DESC",
            limit=3,
        )
        for d in docs:
            entry = dict(d)
            entry["doctype"] = doctype
            recent.append(entry)

    # A NULL creation comes back as None, which can't be compared with a
    # timestamp; Postgres may also return datetimes rather than strings.
    recent.sort(key=lambda x: str(x.get("creation") or ""), reverse=True)

    summary = {
        "total_revenue": flt(revenue[0]["total"], 2) if revenue else 0,
        "outstanding_receivable": flt(receivable[0]["total"], 2) if receivable else 0,
        "outstanding_payable": flt(payable[0]["total"], 2) if payable else 0,
        "total_stock_value": flt(stock_value[0]["total"], 2) if stock_value else 0,
        "recent_documents": [doc for doc in recent if permissions.can(doc["doctype"], "read")][:10],
    }
    # An access profile leaves out the figures of the classes it hides.
    return permissions.redact_rows("report", "dashboard-summary", [summary])[0]


@router.get("/dashboard-summary")
def dashboard_summary(company: str | None = None):
    return _dashboard_summary(get_db(), company)


# --- Profit & Loss ---

def _profit_and_loss(db, company=None, from_date=None, to_date=None):
    """Income and Expense accounts grouped by root_type."""
    permissions.require_artifact("report", "profit-and-loss")
    filters = {"is_group": 0}
    if company:
        filters["company"] = company

    accounts = db.get_all(
        "Account", filters=filters,
        fields=["name", "account_name", "root_type", "report_type"],
        order_by="root_type, name",
    )

    date_clause = ""
    params = []
    if from_date:
        date_clause += " AND posting_date >= ?"
        params.append(from_date)
    if to_date:
        date_clause += " AND posting_date <= ?"
        params.append(to_date)
    if company:
        date_clause += " AND company = ?"
        params.append(company)

    gl_data = db.sql(
        f"""SELECT account,
                   COALESCE(SUM(debit), 0) as total_debit,
                   COALESCE(SUM(credit), 0) as total_credit
            FROM "GL Entry"
            WHERE is_cancelled = 0 {date_clause}
            GROUP BY account""",
        params,
    )
    gl_map = {row["account"]: row for row in gl_data}

    income_rows = []
    expense_rows = []
    total_income = 0
    total_expense = 0

    for acc in accounts:
        if acc["root_type"] not in ("Income", "Expense"):
            continue
        gl = gl_map.get(acc["name"])
        if not gl:
            continue
        debit = flt(gl["total_debit"], 2)
        credit = flt(gl["total_credit"], 2)
        if not debit and not credit:
            continue
        # Income: credit balance (positive = earned). Expense: debit balance (positive = spent).
        balance = flt(credit - debit, 2) if acc["root_type"] == "Income" else flt(debit - credit, 2)
        row = {
            "account": acc["name"],
            "account_name": acc["account_name"],
            "root_type": acc["root_type"],
            "amount": balance,
        }
        if acc["root_type"] == "Income":
            income_rows.append(row)
            total_income += balance
        else:
            expense_rows.append(row)
            total_expense += balance

    return {
        "income": income_rows,
        "expense": expense_rows,
        "total_income": flt(total_income, 2),
        "total_expense": flt(total_expense, 2),
        "net_profit": flt(total_income - total_expense, 2),
    }


@router.get("/profit-and-loss")
def profit_and_loss(
    company: str | None = None,
    from_date: str | None = None,
    to_date: str | None = None,
    presentation_currency: str | None = None,
):
    db = get_db()
    return _present(db, _profit_and_loss(db, company, from_date, to_date),
                    company, presentation_currency, to_date)


# --- Balance Sheet ---

def _balance_sheet(db, company=None, as_of_date=None):
    """Asset, Liability, and Equity accounts as of a date."""
    permissions.require_artifact("report", "balance-sheet")
    filters = {"is_group": 0}
    if company:
        filters["company"] = company

    accounts = db.get_all(
        "Account", filters=filters,
        fields=["name", "account_name", "root_type", "report_type"],
        order_by="root_type, name",
    )

    date_clause = ""
    params = []
    if as_of_date:
        date_clause += " AND posting_date <= ?"
        params.append(as_of_date)
    if company:
        date_clause += " AND company = ?"
        params.append(company)

    gl_data = db.sql(
        f"""SELECT account,
                   COALESCE(SUM(debit), 0) as total_debit,
                   COALESCE(SUM(credit), 0) as total_credit
            FROM "GL Entry"
            WHERE is_cancelled = 0 {date_clause}
            GROUP BY account""",
        params,
    )
    gl_map = {row["account"]: row for row in gl_data}

    asset_rows = []
    liability_rows = []
    equity_rows = []
    total_asset = 0
    total_liability = 0
    total_equity = 0

    for acc in accounts:
        if acc["root_type"] not in ("Asset", "Liability", "Equity"):
            continue
        gl = gl_map.get(acc["name"])
        if not gl:
            continue
        debit = flt(gl["total_debit"], 2)
        credit = flt(gl["total_credit"], 2)
        if not debit and not credit:
            continue
        # Asset: debit balance. Liability/Equity: credit balance.
        if acc["root_type"] == "Asset":
            balance = flt(debit - credit, 2)
        else:
            balance = flt(credit - debit, 2)
        row = {
            "account": acc["name"],
            "account_name": acc["account_name"],
            "root_type": acc["root_type"],
            "balance": balance,
        }
        if acc["root_type"] == "Asset":
            asset_rows.append(row)
            total_asset += balance
        elif acc["root_type"] == "Liability":
            liability_rows.append(row)
            total_liability += balance
        else:
            equity_rows.append(row)
            total_equity += balance

    # Add retained earnings (net P&L) to equity
    pl = _profit_and_loss(db, company, to_date=as_of_date)
    net_profit = flt(pl["net_profit"], 2)
    if net_profit:
        equity_rows.append({
            "account": "Retained Earnings (Current Period)",
            "account_name": "Retained Earnings (Current Period)",
            "root_type": "Equity",
            "balance": net_profit,
        })
        total_equity += net_profit

    return {
        "assets": asset_rows,
        "liabilities": liability_rows,
        "equity": equity_rows,
        "total_assets": flt(total_asset, 2),
        "total_liabilities": flt(total_liability, 2),
        "total_equity": flt(total_equity, 2),
        "total_liabilities_and_equity": flt(total_liability + total_equity, 2),
    }


@router.get("/balance-sheet")
def balance_sheet(
    company: str | None = None,
    as_of_date: str | None = None,
    presentation_currency: str | None = None,
):
    db = get_db()
    return _present(db, _balance_sheet(db, company, as_of_date),
                    company, presentation_currency, as_of_date)


# --- Accounts Receivable Aging ---

def _ar_aging(db, company=None, as_of_date=None):
    """Outstanding Sales Invoices bucketed by age, as of a given date.

    Rebuilds the outstanding balance historically rather than using the
    current `outstanding_amount` column, so setting as_of_date to a past
    date actually "rewinds" the ledger:

      outstanding_at_date = grand_total
                            - Payment Entries allocated ≤ as_of_date
                            - Credit Notes (return SIs) posted ≤ as_of_date
    """
    permissions.require_artifact("report", "ar-aging")
    if not as_of_date:
        as_of_date = date.today().isoformat()

    where = [
        "si.docstatus = 1",
        "COALESCE(si.is_return, 0) = 0",
        "si.posting_date <= ?",
    ]
    params: list = [as_of_date]
    if company:
        where.append("si.company = ?")
        params.append(company)
    assigned = permissions.scope_sql("customer", "si.customer")
    if assigned:
        where.append(assigned)

    # Per-invoice outstanding_at_date is computed with two correlated
    # sub-queries: sum allocations and sum credit-note reductions, both
    # filtered to documents that existed on as_of_date.
    invoices = db.sql(
        f"""SELECT si.name, si.customer, si.posting_date, si.due_date,
                   si.grand_total, COALESCE(si.conversion_rate, 1) AS conversion_rate,
                   si.grand_total
                     - COALESCE((
                         SELECT SUM(per.allocated_amount)
                         FROM "Payment Entry Reference" per
                         JOIN "Payment Entry" pe ON pe.name = per.parent
                         WHERE pe.docstatus = 1
                           AND pe.posting_date <= ?
                           AND per.reference_doctype = 'Sales Invoice'
                           AND per.reference_name = si.name
                       ), 0)
                     - COALESCE((
                         SELECT SUM(ABS(sir.grand_total))
                         FROM "Sales Invoice" sir
                         WHERE sir.docstatus = 1
                           AND sir.is_return = 1
                           AND sir.return_against = si.name
                           AND sir.posting_date <= ?
                       ), 0) AS outstanding_at_date
            FROM "Sales Invoice" si
            WHERE {' AND '.join(where)}
            ORDER BY si.due_date""",
        [as_of_date, as_of_date] + params,
    )

    rows = []
    totals = {"outstanding": 0, "current": 0, "b1_30": 0, "b31_60": 0, "b61_90": 0, "b90_plus": 0}

    for inv in invoices:
        # outstanding_at_date is in the invoice's document currency; scale by its
        # own historical rate so the report aggregates in base currency.
        outstanding = flt(flt(inv["outstanding_at_date"], 2) * flt(inv["conversion_rate"] or 1), 2)
        if outstanding <= 0:
            continue

        due = inv["due_date"] or inv["posting_date"]
        days_overdue = (date.fromisoformat(as_of_date) - date.fromisoformat(due)).days
        if days_overdue < 0:
            days_overdue = 0

        bucket = {"current": 0, "b1_30": 0, "b31_60": 0, "b61_90": 0, "b90_plus": 0}
        if days_overdue == 0:
            bucket["current"] = outstanding
        elif days_overdue <= 30:
            bucket["b1_30"] = outstanding
        elif days_overdue <= 60:
            bucket["b31_60"] = outstanding
        elif days_overdue <= 90:
            bucket["b61_90"] = outstanding
        else:
            bucket["b90_plus"] = outstanding

        customer_name = db.get_value("Customer", inv["customer"], "customer_name") or inv["customer"]
        rows.append({
            "invoice": inv["name"],
            "customer": inv["customer"],
            "customer_name": customer_name,
            "posting_date": inv["posting_date"],
            "due_date": due,
            "days_overdue": max(days_overdue, 0),
            "outstanding": outstanding,
            **bucket,
        })

        totals["outstanding"] += outstanding
        for k in bucket:
            totals[k] += bucket[k]

    for k in totals:
        totals[k] = flt(totals[k], 2)

    return {"rows": rows, "totals": totals, "as_of_date": as_of_date}


@router.get("/ar-aging")
def ar_aging(
    company: str | None = None,
    as_of_date: str | None = None,
):
    return _ar_aging(get_db(), company, as_of_date)


# --- Accounts Payable Aging ---

def _ap_aging(db, company=None, as_of_date=None):
    """Outstanding Purchase Invoices bucketed by age, as of a given date.

    Mirror image of _ar_aging — rebuilds outstanding historically so
    past-date queries reflect what was open on that date.
    """
    permissions.require_artifact("report", "ap-aging")
    if not as_of_date:
        as_of_date = date.today().isoformat()

    where = [
        "pi.docstatus = 1",
        "COALESCE(pi.is_return, 0) = 0",
        "pi.posting_date <= ?",
    ]
    params: list = [as_of_date]
    if company:
        where.append("pi.company = ?")
        params.append(company)

    invoices = db.sql(
        f"""SELECT pi.name, pi.supplier, pi.posting_date, pi.due_date,
                   pi.grand_total, COALESCE(pi.conversion_rate, 1) AS conversion_rate,
                   pi.grand_total
                     - COALESCE((
                         SELECT SUM(per.allocated_amount)
                         FROM "Payment Entry Reference" per
                         JOIN "Payment Entry" pe ON pe.name = per.parent
                         WHERE pe.docstatus = 1
                           AND pe.posting_date <= ?
                           AND per.reference_doctype = 'Purchase Invoice'
                           AND per.reference_name = pi.name
                       ), 0)
                     - COALESCE((
                         SELECT SUM(ABS(pir.grand_total))
                         FROM "Purchase Invoice" pir
                         WHERE pir.docstatus = 1
                           AND pir.is_return = 1
                           AND pir.return_against = pi.name
                           AND pir.posting_date <= ?
                       ), 0) AS outstanding_at_date
            FROM "Purchase Invoice" pi
            WHERE {' AND '.join(where)}
            ORDER BY pi.due_date""",
        [as_of_date, as_of_date] + params,
    )

    rows = []
    totals = {"outstanding": 0, "current": 0, "b1_30": 0, "b31_60": 0, "b61_90": 0, "b90_plus": 0}

    for inv in invoices:
        # outstanding_at_date is in the invoice's document currency; scale by its
        # own historical rate so the report aggregates in base currency.
        outstanding = flt(flt(inv["outstanding_at_date"], 2) * flt(inv["conversion_rate"] or 1), 2)
        if outstanding <= 0:
            continue

        due = inv["due_date"] or inv["posting_date"]
        days_overdue = (date.fromisoformat(as_of_date) - date.fromisoformat(due)).days
        if days_overdue < 0:
            days_overdue = 0

        bucket = {"current": 0, "b1_30": 0, "b31_60": 0, "b61_90": 0, "b90_plus": 0}
        if days_overdue == 0:
            bucket["current"] = outstanding
        elif days_overdue <= 30:
            bucket["b1_30"] = outstanding
        elif days_overdue <= 60:
            bucket["b31_60"] = outstanding
        elif days_overdue <= 90:
            bucket["b61_90"] = outstanding
        else:
            bucket["b90_plus"] = outstanding

        supplier_name = db.get_value("Supplier", inv["supplier"], "supplier_name") or inv["supplier"]
        rows.append({
            "invoice": inv["name"],
            "supplier": inv["supplier"],
            "supplier_name": supplier_name,
            "posting_date": inv["posting_date"],
            "due_date": due,
            "days_overdue": max(days_overdue, 0),
            "outstanding": outstanding,
            **bucket,
        })

        totals["outstanding"] += outstanding
        for k in bucket:
            totals[k] += bucket[k]

    for k in totals:
        totals[k] = flt(totals[k], 2)

    return {"rows": rows, "totals": totals, "as_of_date": as_of_date}


@router.get("/ap-aging")
def ap_aging(
    company: str | None = None,
    as_of_date: str | None = None,
):
    return _ap_aging(get_db(), company, as_of_date)


@router.get("/registered")
def registered_reports():
    """The reports a deployment has registered that the caller may open."""
    from api import services
    return {"reports": [{"name": name, "description": meta["description"], "filters": meta["filters"]}
                        for name, meta in services.REGISTERED_REPORTS.items()
                        if not permissions.artifact_denied("report", name)]}


@router.get("/registered/{name}")
def registered_report(name: str, request: Request, user: dict = Depends(require_role("viewer"))):
    from api import services
    if name not in services.REGISTERED_REPORTS:
        raise HTTPException(status_code=404, detail=f"Unknown report: {name}")
    try:
        return services.run_registered_report(name, dict(request.query_params), user)
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc))

