import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendDir = path.resolve(__dirname, "..");

const {
  addDaysIso,
  expiryStatus,
  filterStockRows,
  groupStockRowsByWarehouse,
  summarizeStockRows,
} = await import(
  pathToFileURL(path.join(frontendDir, "src/lib/stock-detail.ts")).href
);

const TODAY = "2026-12-15";

const SAMPLE_ROWS = [
  {
    item_code: "CAT-1",
    item_name: "Catheter",
    stock_uom: "Stk",
    warehouse: "CONSI-USZ",
    warehouse_name: "Consi USZ",
    consignment_customer: "CUST-USZ",
    consignment_customer_name: "Universitätsspital Zürich",
    location: "OP-2",
    batch_no: "LOT-EXP",
    expiry_date: "2026-11-01",
    batch_blocked: 0,
    actual_qty: 2,
  },
  {
    item_code: "CAT-1",
    item_name: "Catheter",
    stock_uom: "Stk",
    warehouse: "MAIN",
    warehouse_name: "Hauptlager",
    consignment_customer: null,
    consignment_customer_name: null,
    location: "A-04",
    batch_no: "LOT-SOON",
    expiry_date: "2027-02-01",
    batch_blocked: 0,
    actual_qty: 5,
  },
  {
    item_code: "CAT-1",
    item_name: "Catheter",
    stock_uom: "Stk",
    warehouse: "MAIN",
    warehouse_name: "Hauptlager",
    consignment_customer: null,
    consignment_customer_name: null,
    location: "A-05",
    batch_no: "LOT-BLK",
    expiry_date: "2028-06-30",
    batch_blocked: 1,
    blocked_reason: "Recall",
    actual_qty: 3,
  },
  {
    item_code: "CAT-1",
    item_name: "Catheter",
    stock_uom: "Stk",
    warehouse: "CONSI-BASEL",
    warehouse_name: "Consi Basel",
    consignment_customer: "CUST-USB",
    consignment_customer_name: "Basel Spital",
    location: "Kardio",
    batch_no: "LOT-OK",
    expiry_date: "2028-12-31",
    batch_blocked: 0,
    actual_qty: 4,
  },
];

test("expiryStatus classifies blocked, expired, expiring_soon, ok, and none", () => {
  assert.equal(addDaysIso("2026-12-15", 90), "2027-03-15");
  assert.equal(expiryStatus({ batch_blocked: 1, expiry_date: "2020-01-01" }, TODAY), "blocked");
  assert.equal(expiryStatus({ batch_blocked: 0, expiry_date: "2026-12-14" }, TODAY), "expired");
  assert.equal(expiryStatus({ batch_blocked: 0, expiry_date: "2027-02-01" }, TODAY), "expiring_soon");
  assert.equal(expiryStatus({ batch_blocked: 0, expiry_date: "2028-01-01" }, TODAY), "ok");
  assert.equal(expiryStatus({ batch_blocked: 0, expiry_date: null }, TODAY), "none");
});

test("filterStockRows filters by own, consignment, expired, and blocked", () => {
  assert.equal(filterStockRows(SAMPLE_ROWS, "all", TODAY).length, 4);
  assert.deepEqual(
    filterStockRows(SAMPLE_ROWS, "own", TODAY).map((r) => r.batch_no),
    ["LOT-SOON", "LOT-BLK"],
  );
  assert.deepEqual(
    filterStockRows(SAMPLE_ROWS, "consignment", TODAY).map((r) => r.batch_no),
    ["LOT-EXP", "LOT-OK"],
  );
  assert.deepEqual(
    filterStockRows(SAMPLE_ROWS, "expired", TODAY).map((r) => r.batch_no),
    ["LOT-EXP"],
  );
  assert.deepEqual(
    filterStockRows(SAMPLE_ROWS, "blocked", TODAY).map((r) => r.batch_no),
    ["LOT-BLK"],
  );
});

test("groupStockRowsByWarehouse puts own warehouses first and sums quantities", () => {
  const groups = groupStockRowsByWarehouse(SAMPLE_ROWS);
  assert.deepEqual(
    groups.map((g) => ({ wh: g.warehouse, consi: g.isConsignment, total: g.totalQty })),
    [
      { wh: "MAIN", consi: false, total: 8 },
      { wh: "CONSI-BASEL", consi: true, total: 4 },
      { wh: "CONSI-USZ", consi: true, total: 2 },
    ],
  );
});

test("summarizeStockRows computes totals cleanly when no server summary is given", () => {
  const sum = summarizeStockRows(SAMPLE_ROWS, undefined, TODAY);
  assert.deepEqual(sum, {
    total_qty: 14,
    own_qty: 8,
    consignment_qty: 6,
    expired_qty: 2,
    blocked_qty: 3,
    reserved_qty: 0,
    available_qty: 9,
  });
});

test("en, de, and fr locales define all stock-detail view report keys", () => {
  const keys = [
    "expiringSoon",
    "blockedBadge",
    "stockOnHand",
    "stockTotal",
    "ownWarehouses",
    "ownWarehouseBadge",
    "consignmentBadge",
    "reserved",
    "lotSerial",
    "groupByWarehouse",
    "moreFilters",
    "openFullStockView",
    "searchItemStock",
    "searchAllStock",
  ];
  for (const lang of ["en", "de", "fr"]) {
    const locale = JSON.parse(
      fs.readFileSync(path.join(frontendDir, `src/i18n/locales/${lang}.json`), "utf8"),
    );
    for (const k of keys) {
      assert.ok(locale.reports?.[k], `${lang}.json missing reports.${k}`);
    }
  }
});
