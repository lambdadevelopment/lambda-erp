/**
 * Pure grouping, status, and filtering helpers for the single-screen Stock View
 * (shared by `/reports/stock-detail` and the embedded Item detail stock card).
 */

export interface StockDetailRow {
  item_code: string;
  item_name?: string | null;
  item_group?: string | null;
  stock_uom?: string | null;
  has_serial_no?: number;
  warehouse: string;
  warehouse_name?: string | null;
  consignment_customer?: string | null;
  consignment_customer_name?: string | null;
  location?: string | null;
  batch_no?: string | null;
  batch?: string | null;
  expiry_date?: string | null;
  batch_blocked?: number;
  blocked_reason?: string | null;
  serial_nos?: string[];
  actual_qty: number;
  [key: string]: any;
}

export interface StockDetailSummary {
  total_qty: number;
  own_qty: number;
  consignment_qty: number;
  expired_qty: number;
  blocked_qty: number;
  reserved_qty: number;
  available_qty: number;
}

export type StockStatusFilter = "all" | "own" | "consignment" | "expired" | "blocked";
export type ExpiryStatus = "blocked" | "expired" | "expiring_soon" | "ok" | "none";

export interface WarehouseStockGroup {
  key: string;
  warehouse: string;
  warehouseName: string;
  isConsignment: boolean;
  consignmentCustomer: string | null;
  consignmentCustomerName: string | null;
  totalQty: number;
  rows: StockDetailRow[];
}

/** Add `days` calendar days to an ISO `YYYY-MM-DD` date string (UTC-safe). */
export function addDaysIso(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.slice(0, 10).split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

/** Classify a stock row's sellability/expiry state relative to `todayIso` (`YYYY-MM-DD`). */
export function expiryStatus(
  row: Pick<StockDetailRow, "expiry_date" | "batch_blocked">,
  todayIso: string,
  soonDays: number = 90,
): ExpiryStatus {
  if (row.batch_blocked) return "blocked";
  const exp = row.expiry_date ? String(row.expiry_date).slice(0, 10) : "";
  if (!exp) return "none";
  if (exp < todayIso) return "expired";
  if (exp <= addDaysIso(todayIso, soonDays)) return "expiring_soon";
  return "ok";
}

/** Filter rows by a quick status pill (`all`, `own`, `consignment`, `expired`, `blocked`). */
export function filterStockRows(
  rows: StockDetailRow[],
  filter: StockStatusFilter,
  todayIso: string,
): StockDetailRow[] {
  if (filter === "all") return rows;
  if (filter === "own") return rows.filter((r) => !r.consignment_customer);
  if (filter === "consignment") return rows.filter((r) => Boolean(r.consignment_customer));
  if (filter === "blocked") return rows.filter((r) => Boolean(r.batch_blocked));
  // "expired": expired batches that aren't separately quality-blocked
  return rows.filter((r) => !r.batch_blocked && expiryStatus(r, todayIso) === "expired");
}

/**
 * Group stock rows by warehouse: own warehouses first (sorted by name), then
 * consignment warehouses (sorted by customer / warehouse name).
 */
export function groupStockRowsByWarehouse(rows: StockDetailRow[]): WarehouseStockGroup[] {
  const byWh = new Map<string, WarehouseStockGroup>();
  for (const row of rows) {
    const wh = row.warehouse || "";
    let group = byWh.get(wh);
    if (!group) {
      group = {
        key: wh,
        warehouse: wh,
        warehouseName: row.warehouse_name || wh,
        isConsignment: Boolean(row.consignment_customer),
        consignmentCustomer: row.consignment_customer || null,
        consignmentCustomerName: row.consignment_customer_name || row.consignment_customer || null,
        totalQty: 0,
        rows: [],
      };
      byWh.set(wh, group);
    }
    group.totalQty += Number(row.actual_qty) || 0;
    group.rows.push(row);
  }
  return Array.from(byWh.values()).sort((a, b) => {
    if (a.isConsignment !== b.isConsignment) return a.isConsignment ? 1 : -1;
    const labelA = (a.isConsignment ? a.consignmentCustomerName || a.warehouseName : a.warehouseName).toLowerCase();
    const labelB = (b.isConsignment ? b.consignmentCustomerName || b.warehouseName : b.warehouseName).toLowerCase();
    return labelA.localeCompare(labelB);
  });
}

/** Summarize stock rows, preferring the server summary when provided. */
export function summarizeStockRows(
  rows: StockDetailRow[],
  apiSummary?: StockDetailSummary,
  todayIso: string = new Date().toISOString().slice(0, 10),
): StockDetailSummary {
  if (apiSummary) return apiSummary;
  let total_qty = 0;
  let own_qty = 0;
  let consignment_qty = 0;
  let expired_qty = 0;
  let blocked_qty = 0;
  for (const r of rows) {
    const qty = Number(r.actual_qty) || 0;
    total_qty += qty;
    if (r.consignment_customer) consignment_qty += qty;
    else own_qty += qty;
    if (r.batch_blocked) blocked_qty += qty;
    else if (expiryStatus(r, todayIso) === "expired") expired_qty += qty;
  }
  return {
    total_qty,
    own_qty,
    consignment_qty,
    expired_qty,
    blocked_qty,
    reserved_qty: 0,
    available_qty: Math.max(0, total_qty - blocked_qty - expired_qty),
  };
}
