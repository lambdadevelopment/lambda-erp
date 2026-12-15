import { useEffect, useMemo, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { useTranslation } from "react-i18next";
import {
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Layers,
  Search,
  SlidersHorizontal,
  X,
} from "lucide-react";
import {
  useBatchChanges,
  useBatchMovements,
  useBatchRecipients,
  useStockDetail,
} from "@/hooks/use-report";
import { useUrlPatch, useUrlState } from "@/hooks/use-url-state";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { LinkField } from "@/components/document/link-field";
import { backStateHere } from "@/lib/back-to";
import { getStockColumns } from "@/lib/stock-columns";
import {
  expiryStatus,
  filterStockRows,
  groupStockRowsByWarehouse,
  summarizeStockRows,
  type StockDetailRow,
  type StockStatusFilter,
} from "@/lib/stock-detail";
import { cn, formatNumber } from "@/lib/utils";

const docSlug = (doctype: string) => doctype.toLowerCase().replace(/ /g, "-");
const todayIso = () => new Date().toISOString().slice(0, 10);

export interface StockDetailViewProps {
  /** When set, locks the view to one item (embedded inside the Item detail page). */
  itemCode?: string;
  /** Sync filter state with URL search parameters (true on `/reports/stock-detail`). */
  syncUrl?: boolean;
}

/**
 * Single-screen stock overview: Warehouse (Own / Consignment) · Bin/Location ·
 * Lot / Serial · Expiry & Status · Qty, with summary strip, quick search,
 * warehouse grouping, and inline batch movement/recipient/audit drilldown.
 */
export function StockDetailView({ itemCode: fixedItemCode, syncUrl = false }: StockDetailViewProps) {
  const { t } = useTranslation();
  const location = useLocation();
  const isEmbedded = Boolean(fixedItemCode);
  const patchUrl = useUrlPatch();

  const [urlItemCode] = useUrlState<string>("item_code", "");
  const [urlWarehouse] = useUrlState<string>("warehouse", "");
  const [urlBatch] = useUrlState<string>("batch_no", "");
  const [urlPrefix] = useUrlState<string>("item_prefix", "");
  const [urlExpiring] = useUrlState<string>("expiring_before", "");
  const [urlLocation] = useUrlState<string>("location", "");
  const [urlCustomer] = useUrlState<string>("consignment_customer", "");
  const [urlConsignment] = useUrlState<string>("consignment", "");
  const [urlSearch] = useUrlState<string>("search", "");

  const [searchInput, setSearchInput] = useState(syncUrl ? urlSearch : "");
  const [debouncedSearch, setDebouncedSearch] = useState(syncUrl ? urlSearch : "");

  // Advanced filters (used on full report page).
  const [itemCode, setItemCode] = useState(syncUrl ? urlItemCode : "");
  const [warehouse, setWarehouse] = useState(syncUrl ? urlWarehouse : "");
  const [batch, setBatch] = useState(syncUrl ? urlBatch : "");
  const [prefix, setPrefix] = useState(syncUrl ? urlPrefix : "");
  const [expiring, setExpiring] = useState(syncUrl ? urlExpiring : "");
  const [binLocation, setBinLocation] = useState(syncUrl ? urlLocation : "");
  const [customer, setCustomer] = useState(syncUrl ? urlCustomer : "");

  const initialScope: StockStatusFilter =
    syncUrl && urlConsignment === "true"
      ? "consignment"
      : syncUrl && urlConsignment === "false"
        ? "own"
        : "all";
  const [statusFilter, setStatusFilter] = useState<StockStatusFilter>(initialScope);
  const [groupByWarehouse, setGroupByWarehouse] = useState<boolean>(isEmbedded);
  const [showAdvanced, setShowAdvanced] = useState<boolean>(() =>
    Boolean(
      syncUrl &&
        (urlItemCode || urlWarehouse || urlBatch || urlPrefix || urlExpiring || urlLocation || urlCustomer),
    ),
  );
  const [selected, setSelected] = useState<{ batch_no: string; item_code: string } | null>(null);
  const [expandedSerials, setExpandedSerials] = useState<Record<string, boolean>>({});

  // Debounce quick search for responsive live filtering without spamming requests.
  useEffect(() => {
    const id = window.setTimeout(() => {
      const trimmed = searchInput.trim();
      setDebouncedSearch(trimmed);
      if (syncUrl && trimmed !== urlSearch) {
        patchUrl({ search: trimmed || null });
      }
    }, 250);
    return () => window.clearTimeout(id);
  }, [searchInput, syncUrl, urlSearch, patchUrl]);

  const queryParams = useMemo(() => {
    const f: Record<string, string> = {};
    if (fixedItemCode) {
      f.item_code = fixedItemCode;
    } else if (syncUrl) {
      if (urlItemCode) f.item_code = urlItemCode;
      if (urlWarehouse) f.warehouse = urlWarehouse;
      if (urlBatch) f.batch_no = urlBatch;
      if (urlPrefix) f.item_prefix = urlPrefix;
      if (urlExpiring) f.expiring_before = urlExpiring;
      if (urlLocation) f.location = urlLocation;
      if (urlCustomer) f.consignment_customer = urlCustomer;
    }
    if (debouncedSearch) f.search = debouncedSearch;
    return f;
  }, [
    fixedItemCode,
    syncUrl,
    urlItemCode,
    urlWarehouse,
    urlBatch,
    urlPrefix,
    urlExpiring,
    urlLocation,
    urlCustomer,
    debouncedSearch,
  ]);

  const { data, isLoading, error, refetch } = useStockDetail(queryParams);
  const movements = useBatchMovements(selected);
  const recipients = useBatchRecipients(selected);
  const changes = useBatchChanges(selected);

  const today = useMemo(() => todayIso(), []);
  const allRows: StockDetailRow[] = data?.rows ?? [];
  const summary = useMemo(
    () => summarizeStockRows(allRows, data?.summary, today),
    [allRows, data?.summary, today],
  );
  const visibleRows = useMemo(
    () => filterStockRows(allRows, statusFilter, today),
    [allRows, statusFilter, today],
  );
  const groups = useMemo(
    () => (groupByWarehouse ? groupStockRowsByWarehouse(visibleRows) : []),
    [groupByWarehouse, visibleRows],
  );

  // Single UOM label when all rows share one unit (e.g. embedded on an Item page).
  const sharedUom = useMemo(() => {
    const uoms = new Set(allRows.map((r) => r.stock_uom).filter(Boolean));
    return uoms.size === 1 ? Array.from(uoms)[0] : null;
  }, [allRows]);

  const handleApplyAdvanced = () => {
    if (!syncUrl) return;
    patchUrl({
      item_code: itemCode || null,
      warehouse: warehouse || null,
      batch_no: batch.trim() || null,
      item_prefix: prefix.trim() || null,
      expiring_before: expiring || null,
      location: binLocation.trim() || null,
      consignment_customer: customer || null,
      search: searchInput.trim() || null,
    });
    setSelected(null);
    refetch();
  };

  const handleResetFilters = () => {
    setSearchInput("");
    setDebouncedSearch("");
    setStatusFilter("all");
    setItemCode("");
    setWarehouse("");
    setBatch("");
    setPrefix("");
    setExpiring("");
    setBinLocation("");
    setCustomer("");
    setSelected(null);
    if (syncUrl) {
      patchUrl({
        item_code: null,
        warehouse: null,
        batch_no: null,
        item_prefix: null,
        expiring_before: null,
        location: null,
        consignment_customer: null,
        consignment: null,
        search: null,
      });
    }
  };

  const setScopeFilter = (next: StockStatusFilter) => {
    setStatusFilter((prev) => (prev === next && next !== "all" ? "all" : next));
    if (syncUrl) {
      const consignmentParam = next === "consignment" ? "true" : next === "own" ? "false" : null;
      patchUrl({ consignment: consignmentParam });
    }
  };

  const pluginColumns = getStockColumns();
  const hasActiveFilters =
    statusFilter !== "all" ||
    Boolean(debouncedSearch) ||
    Boolean(
      syncUrl &&
        (urlItemCode || urlWarehouse || urlBatch || urlPrefix || urlExpiring || urlLocation || urlCustomer),
    );

  // If the current principal is denied the stock-detail report when embedded on an Item page, fail quietly.
  if (isEmbedded && error) {
    return null;
  }

  const th = "px-3 py-2.5 text-left text-xs font-medium uppercase tracking-wide text-fg-muted";
  const backState = backStateHere(location);

  const renderRow = (row: StockDetailRow, idx: number, hideWarehouseCol: boolean) => {
    const status = expiryStatus(row, today);
    const serials = row.serial_nos ?? [];
    const rowKey = `${row.item_code}-${row.warehouse}-${row.location ?? ""}-${row.batch_no ?? ""}-${idx}`;
    const showAllSerials = Boolean(expandedSerials[rowKey]);
    const isSelected =
      selected?.batch_no === row.batch_no && selected?.item_code === row.item_code && Boolean(row.batch_no);

    return (
      <tr
        key={rowKey}
        className={cn(
          "transition-colors hover:bg-surface-subtle/60",
          isSelected && "bg-brand/5",
        )}
      >
        {!isEmbedded && (
          <td className="px-3 py-2.5 align-top">
            <Link
              to={`/masters/item/${encodeURIComponent(row.item_code)}`}
              state={backState}
              className="font-medium text-fg hover:text-brand hover:underline"
            >
              {row.item_code}
            </Link>
            {row.item_name && row.item_name !== row.item_code && (
              <div className="max-w-[240px] truncate text-xs text-fg-muted">{row.item_name}</div>
            )}
          </td>
        )}
        {!hideWarehouseCol && (
          <td className="px-3 py-2.5 align-top">
            <div className="flex flex-wrap items-center gap-1.5">
              <Link
                to={`/masters/warehouse/${encodeURIComponent(row.warehouse)}`}
                state={backState}
                className="font-medium text-fg hover:text-brand hover:underline"
              >
                {row.warehouse_name || row.warehouse}
              </Link>
              {row.consignment_customer ? (
                <Link
                  to={`/masters/customer/${encodeURIComponent(row.consignment_customer)}`}
                  state={backState}
                  className="inline-flex items-center rounded-full bg-sky-50 px-2 py-0.5 text-[11px] font-medium text-sky-700 ring-1 ring-inset ring-sky-200 hover:bg-sky-100"
                >
                  {t("reports.consignmentBadge", { defaultValue: "Consignment" })}
                  {" · "}
                  {row.consignment_customer_name || row.consignment_customer}
                </Link>
              ) : (
                <span className="inline-flex items-center rounded-full bg-surface-subtle px-2 py-0.5 text-[11px] font-medium text-fg-muted ring-1 ring-inset ring-line">
                  {t("reports.ownWarehouseBadge", { defaultValue: "Own" })}
                </span>
              )}
            </div>
          </td>
        )}
        <td className="px-3 py-2.5 align-top">
          {row.location ? (
            <span className="inline-flex rounded bg-surface-subtle px-1.5 py-0.5 font-mono text-xs text-fg ring-1 ring-inset ring-line">
              {row.location}
            </span>
          ) : (
            <span className="text-fg-muted/50">—</span>
          )}
        </td>
        <td className="px-3 py-2.5 align-top">
          <div className="space-y-1">
            {row.batch_no ? (
              row.batch ? (
                <Link
                  to={`/masters/batch/${encodeURIComponent(row.batch)}`}
                  state={backState}
                  className="font-mono text-xs font-medium text-fg hover:text-brand hover:underline"
                >
                  {row.batch_no}
                </Link>
              ) : (
                <span className="font-mono text-xs font-medium text-fg">{row.batch_no}</span>
              )
            ) : serials.length === 0 ? (
              <span className="text-fg-muted/50">—</span>
            ) : null}
            {serials.length > 0 && (
              <div className="flex flex-wrap items-center gap-1">
                {(showAllSerials ? serials : serials.slice(0, 3)).map((sn) => (
                  <span
                    key={sn}
                    className="inline-flex rounded bg-surface-subtle px-1.5 py-0.5 font-mono text-[11px] text-fg-muted ring-1 ring-inset ring-line"
                  >
                    {sn}
                  </span>
                ))}
                {serials.length > 3 && (
                  <button
                    type="button"
                    onClick={() =>
                      setExpandedSerials((prev) => ({ ...prev, [rowKey]: !prev[rowKey] }))
                    }
                    className="text-[11px] font-medium text-brand hover:underline"
                  >
                    {showAllSerials
                      ? t("common.showLess", { defaultValue: "Show less" })
                      : `+${serials.length - 3}`}
                  </button>
                )}
              </div>
            )}
          </div>
        </td>
        <td className="px-3 py-2.5 align-top whitespace-nowrap">
          <div className="flex flex-wrap items-center gap-1.5">
            {row.expiry_date ? (
              <span
                className={cn(
                  "tabular-nums text-sm",
                  status === "expired"
                    ? "font-medium text-red-600"
                    : status === "expiring_soon"
                      ? "font-medium text-amber-700"
                      : "text-fg",
                )}
              >
                {String(row.expiry_date).slice(0, 10)}
              </span>
            ) : (
              status !== "blocked" && <span className="text-fg-muted/50">—</span>
            )}
            {status === "blocked" && (
              <span
                title={row.blocked_reason || undefined}
                className="inline-flex rounded-full bg-rose-50 px-2 py-0.5 text-[11px] font-medium text-rose-700 ring-1 ring-inset ring-rose-200"
              >
                {t("reports.blockedBadge", { defaultValue: "Blocked" })}
              </span>
            )}
            {status === "expired" && (
              <span className="inline-flex rounded-full bg-red-50 px-2 py-0.5 text-[11px] font-medium text-red-700 ring-1 ring-inset ring-red-200">
                {t("reports.expired", { defaultValue: "expired" })}
              </span>
            )}
            {status === "expiring_soon" && (
              <span className="inline-flex rounded-full bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-700 ring-1 ring-inset ring-amber-200">
                {t("reports.expiringSoon", { defaultValue: "expiring soon" })}
              </span>
            )}
          </div>
        </td>
        {pluginColumns.map((column) => (
          <td key={column.key} className="px-3 py-2.5 align-top text-fg-muted">
            {column.render ? column.render(row) : (row[column.key] ?? "")}
          </td>
        ))}
        <td className="px-3 py-2.5 align-top text-right tabular-nums whitespace-nowrap">
          <span className="font-semibold text-fg">{formatNumber(row.actual_qty)}</span>
          {row.stock_uom && (
            <span className="ml-1 text-xs text-fg-muted">{row.stock_uom}</span>
          )}
        </td>
        <td className="px-3 py-2.5 align-top text-right whitespace-nowrap">
          {row.batch_no ? (
            <button
              type="button"
              className="text-xs font-medium text-brand hover:underline"
              onClick={() =>
                setSelected((prev) =>
                  prev?.batch_no === row.batch_no && prev?.item_code === row.item_code
                    ? null
                    : { batch_no: row.batch_no!, item_code: row.item_code },
                )
              }
            >
              {t("reports.showMovements", { defaultValue: "Movements" })}
            </button>
          ) : null}
        </td>
      </tr>
    );
  };

  const renderTableHeader = (hideWarehouseCol: boolean) => (
    <thead className="bg-surface-subtle/70">
      <tr>
        {!isEmbedded && (
          <th className={th}>{t("fields.Item Code", { defaultValue: "Item" })}</th>
        )}
        {!hideWarehouseCol && (
          <th className={th}>{t("fields.Warehouse", { defaultValue: "Warehouse" })}</th>
        )}
        <th className={th}>{t("fields.Storage Location", { defaultValue: "Bin / Location" })}</th>
        <th className={th}>{t("reports.lotSerial", { defaultValue: "Lot / Serial" })}</th>
        <th className={th}>{t("fields.Expiry Date", { defaultValue: "Expiry Date" })}</th>
        {pluginColumns.map((column) => (
          <th key={column.key} className={th}>
            {t(`fields.${column.label}`, { defaultValue: column.label })}
          </th>
        ))}
        <th className="px-3 py-2.5 text-right text-xs font-medium uppercase tracking-wide text-fg-muted">
          {t("fields.Qty", { defaultValue: "Qty" })}
        </th>
        <th className="px-3 py-2.5" />
      </tr>
    </thead>
  );

  const fmtSummaryQty = (v: number) =>
    sharedUom ? `${formatNumber(v)} ${sharedUom}` : formatNumber(v);

  return (
    <div className="space-y-4">
      {/* Summary strip */}
      <div className="flex flex-wrap items-center gap-2">
        <SummaryChip
          label={t("reports.stockTotal", { defaultValue: "Total" })}
          value={fmtSummaryQty(summary.total_qty)}
          active={statusFilter === "all"}
          onClick={() => setScopeFilter("all")}
        />
        <SummaryChip
          label={t("reports.ownWarehouses", { defaultValue: "Own" })}
          value={fmtSummaryQty(summary.own_qty)}
          active={statusFilter === "own"}
          onClick={() => setScopeFilter("own")}
        />
        <SummaryChip
          label={t("reports.consignmentBadge", { defaultValue: "Consignment" })}
          value={fmtSummaryQty(summary.consignment_qty)}
          tone="sky"
          active={statusFilter === "consignment"}
          onClick={() => setScopeFilter("consignment")}
        />
        {summary.reserved_qty > 0 && (
          <SummaryChip
            label={t("reports.reserved", { defaultValue: "Reserved" })}
            value={fmtSummaryQty(summary.reserved_qty)}
            tone="neutral"
          />
        )}
        {summary.expired_qty > 0 && (
          <SummaryChip
            label={t("reports.expired", { defaultValue: "Expired" })}
            value={fmtSummaryQty(summary.expired_qty)}
            tone="red"
            active={statusFilter === "expired"}
            onClick={() => setScopeFilter("expired")}
          />
        )}
        {summary.blocked_qty > 0 && (
          <SummaryChip
            label={t("reports.blockedBadge", { defaultValue: "Blocked" })}
            value={fmtSummaryQty(summary.blocked_qty)}
            tone="rose"
            active={statusFilter === "blocked"}
            onClick={() => setScopeFilter("blocked")}
          />
        )}
        {isEmbedded && fixedItemCode && (
          <Link
            to={`/reports/stock-detail?item_code=${encodeURIComponent(fixedItemCode)}`}
            state={backState}
            className="ml-auto inline-flex items-center gap-1 text-xs font-medium text-brand hover:underline"
          >
            {t("reports.openFullStockView", { defaultValue: "Open full stock view" })}
            <ExternalLink className="h-3.5 w-3.5" />
          </Link>
        )}
      </div>

      {/* Filter & view toolbar */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-[220px] flex-1 max-w-sm">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-fg-muted" />
          <input
            type="text"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                setDebouncedSearch(searchInput.trim());
                if (syncUrl) patchUrl({ search: searchInput.trim() || null });
              }
            }}
            placeholder={
              isEmbedded
                ? t("reports.searchItemStock", { defaultValue: "Filter by warehouse, bin, lot, customer…" })
                : t("reports.searchAllStock", { defaultValue: "Search item, warehouse, bin, lot, customer…" })
            }
            className="block h-9 w-full rounded-lg bg-surface pl-8 pr-8 text-sm text-fg ring-1 ring-line transition-all placeholder:text-fg-muted/70 focus:outline-none focus:ring-2 focus:ring-brand/30"
          />
          {searchInput && (
            <button
              type="button"
              onClick={() => {
                setSearchInput("");
                setDebouncedSearch("");
                if (syncUrl) patchUrl({ search: null });
              }}
              aria-label={t("common.clear", { defaultValue: "Clear" })}
              className="absolute right-2 top-1/2 -translate-y-1/2 text-fg-muted hover:text-fg"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        {/* Own / Consignment quick toggle */}
        <div className="inline-flex rounded-lg bg-surface-subtle p-0.5 ring-1 ring-line">
          {(
            [
              ["all", t("common.all", { defaultValue: "All" })],
              ["own", t("reports.ownWarehouses", { defaultValue: "Own" })],
              ["consignment", t("reports.consignmentBadge", { defaultValue: "Consignment" })],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setScopeFilter(key)}
              className={cn(
                "rounded-md px-2.5 py-1 text-xs font-medium transition-colors",
                statusFilter === key
                  ? "bg-surface text-fg shadow-sm"
                  : "text-fg-muted hover:text-fg",
              )}
            >
              {label}
            </button>
          ))}
        </div>

        {/* Group by warehouse toggle */}
        <button
          type="button"
          onClick={() => setGroupByWarehouse((v) => !v)}
          className={cn(
            "inline-flex h-9 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium ring-1 transition-colors",
            groupByWarehouse
              ? "bg-brand/10 text-brand ring-brand/30"
              : "bg-surface text-fg-muted ring-line hover:text-fg",
          )}
        >
          <Layers className="h-3.5 w-3.5" />
          {t("reports.groupByWarehouse", { defaultValue: "Group by warehouse" })}
        </button>

        {/* Expandable advanced filters (full page only) */}
        {!isEmbedded && (
          <button
            type="button"
            onClick={() => setShowAdvanced((v) => !v)}
            className={cn(
              "inline-flex h-9 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium ring-1 transition-colors",
              showAdvanced
                ? "bg-surface-subtle text-fg ring-line"
                : "bg-surface text-fg-muted ring-line hover:text-fg",
            )}
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
            {t("reports.moreFilters", { defaultValue: "Filters" })}
            {showAdvanced ? (
              <ChevronDown className="h-3.5 w-3.5" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5" />
            )}
          </button>
        )}

        {hasActiveFilters && (
          <button
            type="button"
            onClick={handleResetFilters}
            className="text-xs font-medium text-fg-muted hover:text-fg hover:underline"
          >
            {t("common.reset", { defaultValue: "Reset" })}
          </button>
        )}
      </div>

      {/* Advanced filters panel */}
      {!isEmbedded && showAdvanced && (
        <div className="flex flex-wrap items-end gap-3 rounded-xl bg-surface-subtle/60 p-3 ring-1 ring-line">
          <Input
            label={t("fields.Batch", { defaultValue: "Batch" })}
            value={batch}
            onChange={(e) => setBatch(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && handleApplyAdvanced()}
          />
          <LinkField
            label={t("fields.Item Code", { defaultValue: "Item Code" })}
            value={itemCode}
            onChange={setItemCode}
            linkDoctype="item"
            readOnly={false}
          />
          <Input
            label={t("fields.Item starts with", { defaultValue: "Item starts with" })}
            value={prefix}
            onChange={(e) => setPrefix(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && handleApplyAdvanced()}
          />
          <LinkField
            label={t("fields.Warehouse", { defaultValue: "Warehouse" })}
            value={warehouse}
            onChange={setWarehouse}
            linkDoctype="warehouse"
            readOnly={false}
          />
          <LinkField
            label={t("fields.Consignment Customer", { defaultValue: "Consignment Customer" })}
            value={customer}
            onChange={setCustomer}
            linkDoctype="customer"
            readOnly={false}
          />
          <Input
            label={t("fields.Storage Location", { defaultValue: "Storage Location" })}
            value={binLocation}
            onChange={(e) => setBinLocation(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && handleApplyAdvanced()}
          />
          <Input
            type="date"
            label={t("fields.Expiring before", { defaultValue: "Expiring before" })}
            value={expiring}
            onChange={(e) => setExpiring(e.target.value)}
          />
          <Button onClick={handleApplyAdvanced}>{t("common.apply")}</Button>
        </div>
      )}

      {/* Results */}
      {isLoading ? (
        <p className="py-4 text-sm text-fg-muted">{t("common.loading")}</p>
      ) : visibleRows.length === 0 ? (
        <p className="py-6 text-center text-sm text-fg-muted">
          {t("reports.noStockData", { defaultValue: "No stock data found" })}
        </p>
      ) : groupByWarehouse ? (
        <div className="space-y-3">
          {groups.map((group) => (
            <div
              key={group.key}
              className="overflow-hidden rounded-xl border border-line bg-surface"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-surface-subtle/60 px-3.5 py-2">
                <div className="flex flex-wrap items-center gap-2">
                  <Link
                    to={`/masters/warehouse/${encodeURIComponent(group.warehouse)}`}
                    state={backState}
                    className="text-sm font-semibold text-fg hover:text-brand hover:underline"
                  >
                    {group.warehouseName}
                  </Link>
                  {group.isConsignment && group.consignmentCustomer ? (
                    <Link
                      to={`/masters/customer/${encodeURIComponent(group.consignmentCustomer)}`}
                      state={backState}
                      className="inline-flex items-center rounded-full bg-sky-50 px-2 py-0.5 text-[11px] font-medium text-sky-700 ring-1 ring-inset ring-sky-200 hover:bg-sky-100"
                    >
                      {t("reports.consignmentBadge", { defaultValue: "Consignment" })}
                      {" · "}
                      {group.consignmentCustomerName}
                    </Link>
                  ) : (
                    <span className="inline-flex items-center rounded-full bg-surface px-2 py-0.5 text-[11px] font-medium text-fg-muted ring-1 ring-inset ring-line">
                      {t("reports.ownWarehouseBadge", { defaultValue: "Own" })}
                    </span>
                  )}
                </div>
                <span className="text-xs font-semibold tabular-nums text-fg">
                  {fmtSummaryQty(group.totalQty)}
                </span>
              </div>
              <div className="overflow-x-auto">
                <table className="min-w-full divide-y divide-line text-sm">
                  {renderTableHeader(true)}
                  <tbody className="divide-y divide-line/60">
                    {group.rows.map((row, idx) => renderRow(row, idx, true))}
                  </tbody>
                </table>
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="overflow-hidden rounded-xl border border-line bg-surface">
          <div className="overflow-x-auto">
            <table className="min-w-full divide-y divide-line text-sm">
              {renderTableHeader(false)}
              <tbody className="divide-y divide-line/60">
                {visibleRows.map((row, idx) => renderRow(row, idx, false))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Batch drilldown: Recipients, Audit Changes, Movements */}
      {selected && (recipients.data?.rows?.length ?? 0) > 0 ? (
        <Card>
          <div className="border-b border-line px-4 py-3 text-sm font-medium text-fg">
            {t("reports.batchRecipients", {
              defaultValue: "Who received batch {{batch}}",
              batch: selected.batch_no,
            })}
          </div>
          <div className="overflow-x-auto">
            <table className="min-w-full divide-y divide-line text-sm">
              <thead className="bg-surface-subtle/70">
                <tr>
                  <th className={th}>{t("fields.Customer", { defaultValue: "Customer" })}</th>
                  <th className="px-3 py-2.5 text-right text-xs font-medium uppercase tracking-wide text-fg-muted">
                    {t("fields.Delivered", { defaultValue: "Delivered" })}
                  </th>
                  <th className="px-3 py-2.5 text-right text-xs font-medium uppercase tracking-wide text-fg-muted">
                    {t("fields.Returned", { defaultValue: "Returned" })}
                  </th>
                  <th className="px-3 py-2.5 text-right text-xs font-medium uppercase tracking-wide text-fg-muted">
                    {t("fields.Still With Them", { defaultValue: "Still With Them" })}
                  </th>
                  <th className={th}>{t("fields.Last Delivery", { defaultValue: "Last Delivery" })}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line/60">
                {(recipients.data?.rows ?? []).map((row: any) => (
                  <tr key={`${row.item_code}-${row.customer}`} className="hover:bg-surface-subtle/60">
                    <td className="px-3 py-2 text-fg">
                      {row.customer_name}{" "}
                      <span className="text-xs text-fg-muted">{row.customer}</span>
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums">{formatNumber(row.delivered_qty)}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{formatNumber(row.returned_qty)}</td>
                    <td className="px-3 py-2 text-right font-medium tabular-nums">
                      {formatNumber(row.net_qty)}
                    </td>
                    <td className="px-3 py-2 text-fg-muted">{row.last_date}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      ) : null}

      {selected && (changes.data?.rows?.length ?? 0) > 0 ? (
        <Card>
          <div className="border-b border-line px-4 py-3 text-sm font-medium text-fg">
            {t("reports.batchChanges", {
              defaultValue: "Changes to batch {{batch}}",
              batch: selected.batch_no,
            })}
          </div>
          <ul className="divide-y divide-line/60 text-sm">
            {(changes.data?.rows ?? []).map((row: any, idx: number) => (
              <li key={idx} className="px-4 py-2 text-fg">
                <span className="text-fg-muted">
                  {String(row.changed_at ?? "").slice(0, 16).replace("T", " ")}
                </span>{" "}
                <span className="font-mono text-xs">{row.field}</span>: {row.old_value ?? "–"} →{" "}
                {row.new_value ?? "–"}
                <span className="text-fg-muted">
                  {" "}
                  · {row.changed_by ?? "system"} · {row.source}
                </span>
              </li>
            ))}
          </ul>
        </Card>
      ) : null}

      {selected ? (
        <Card>
          <div className="flex items-center justify-between border-b border-line px-4 py-3">
            <span className="text-sm font-medium text-fg">
              {t("reports.batchMovements", {
                defaultValue: "Movements of batch {{batch}} ({{item}})",
                batch: selected.batch_no,
                item: selected.item_code,
              })}
            </span>
            <button
              type="button"
              onClick={() => setSelected(null)}
              className="text-xs text-fg-muted hover:text-fg"
            >
              {t("common.close", { defaultValue: "Close" })}
            </button>
          </div>
          {movements.isLoading ? (
            <p className="px-4 py-3 text-sm text-fg-muted">{t("common.loading")}</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="min-w-full divide-y divide-line text-sm">
                <thead className="bg-surface-subtle/70">
                  <tr>
                    <th className={th}>{t("fields.Date", { defaultValue: "Date" })}</th>
                    <th className={th}>{t("fields.Warehouse", { defaultValue: "Warehouse" })}</th>
                    <th className={th}>{t("fields.Document", { defaultValue: "Document" })}</th>
                    <th className={th}>{t("fields.Party", { defaultValue: "Party" })}</th>
                    <th className="px-3 py-2.5 text-right text-xs font-medium uppercase tracking-wide text-fg-muted">
                      {t("fields.Qty", { defaultValue: "Qty" })}
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line/60">
                  {(movements.data?.rows ?? []).map((row: any, idx: number) => (
                    <tr key={idx} className="hover:bg-surface-subtle/60">
                      <td className="px-3 py-2 text-fg-muted">{row.posting_date}</td>
                      <td className="px-3 py-2 text-fg">{row.warehouse}</td>
                      <td className="px-3 py-2">
                        <Link
                          to={`/app/${docSlug(row.voucher_type)}/${encodeURIComponent(row.voucher_no)}`}
                          state={backState}
                          className="text-brand hover:underline"
                        >
                          {row.voucher_type} {row.voucher_no}
                        </Link>
                      </td>
                      <td className="px-3 py-2 text-fg-muted">{row.party_name || row.party || ""}</td>
                      <td
                        className={cn(
                          "px-3 py-2 text-right font-medium tabular-nums",
                          row.actual_qty < 0 ? "text-red-600" : "text-emerald-700",
                        )}
                      >
                        {row.actual_qty > 0 ? `+${formatNumber(row.actual_qty)}` : formatNumber(row.actual_qty)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      ) : null}
    </div>
  );
}

function SummaryChip({
  label,
  value,
  tone = "default",
  active = false,
  onClick,
}: {
  label: string;
  value: string;
  tone?: "default" | "sky" | "red" | "rose" | "neutral";
  active?: boolean;
  onClick?: () => void;
}) {
  const toneClasses = {
    default: "bg-surface text-fg ring-line",
    neutral: "bg-surface-subtle text-fg-muted ring-line",
    sky: "bg-sky-50/70 text-sky-900 ring-sky-200",
    red: "bg-red-50/70 text-red-900 ring-red-200",
    rose: "bg-rose-50/70 text-rose-900 ring-rose-200",
  }[tone];

  const interactive = Boolean(onClick);
  const Tag = interactive ? "button" : "div";

  return (
    <Tag
      {...(interactive ? { type: "button" as const, onClick } : {})}
      className={cn(
        "inline-flex items-baseline gap-1.5 rounded-lg px-2.5 py-1.5 text-xs ring-1 transition-all",
        toneClasses,
        interactive && "cursor-pointer hover:ring-brand/50",
        active && "ring-2 ring-brand",
      )}
    >
      <span className="text-fg-muted">{label}</span>
      <span className="font-semibold tabular-nums">{value}</span>
    </Tag>
  );
}
