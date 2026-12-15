import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildDeliverChatPrompt,
  formatDeliverableItemsSummary,
  groupDeliverableBackorders,
  shouldRingBell,
} from "../src/lib/deliverable-backorders.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const localesDir = path.resolve(__dirname, "../src/i18n/locales");

test("groupDeliverableBackorders groups by sales order preserving order and summing qty", () => {
  const groups = groupDeliverableBackorders([
    {
      sales_order: "SO-0002",
      customer: "CUST-A",
      customer_name: "Example Clinic AG",
      delivery_date: "2026-12-20",
      item_code: "ITEM-1",
      item_name: "Sterile Kit",
      warehouse: "Main",
      open_qty: 5,
      deliverable_qty: 3,
    },
    {
      sales_order: "SO-0001",
      customer: "CUST-B",
      customer_name: "Example Hospital",
      delivery_date: "2026-12-22",
      item_code: "ITEM-2",
      item_name: "Sensor Pack",
      warehouse: "Main",
      open_qty: 2,
      deliverable_qty: 2,
    },
    {
      sales_order: "SO-0002",
      customer: "CUST-A",
      customer_name: "Example Clinic AG",
      delivery_date: "2026-12-18",
      item_code: "ITEM-3",
      item_name: "Tube Set",
      warehouse: "Main",
      open_qty: 4,
      deliverable_qty: 4,
    },
    {
      sales_order: "SO-0003",
      customer: "CUST-C",
      customer_name: "Zero Deliverable",
      delivery_date: "2026-12-19",
      item_code: "ITEM-4",
      warehouse: "Main",
      open_qty: 6,
      deliverable_qty: 0,
    },
  ]);

  assert.equal(groups.length, 2);
  assert.equal(groups[0].sales_order, "SO-0002");
  assert.equal(groups[0].lines.length, 2);
  assert.equal(groups[0].total_deliverable_qty, 7);
  assert.equal(groups[0].total_open_qty, 9);
  assert.equal(groups[0].delivery_date, "2026-12-18");
  assert.equal(groups[1].sales_order, "SO-0001");
  assert.equal(groups[1].total_deliverable_qty, 2);
});

test("groupDeliverableBackorders handles empty or null input", () => {
  assert.deepEqual(groupDeliverableBackorders([]), []);
  assert.deepEqual(groupDeliverableBackorders(null), []);
  assert.deepEqual(groupDeliverableBackorders(undefined), []);
});

test("formatDeliverableItemsSummary and buildDeliverChatPrompt include order and receipt details", () => {
  const [order] = groupDeliverableBackorders([
    {
      sales_order: "SO-0042",
      customer: "CUST-A",
      customer_name: "Example AG",
      delivery_date: "2026-12-19",
      item_code: "ITEM-1",
      open_qty: 5,
      deliverable_qty: 5,
    },
    {
      sales_order: "SO-0042",
      customer: "CUST-A",
      customer_name: "Example AG",
      delivery_date: "2026-12-19",
      item_code: "ITEM-2",
      open_qty: 3,
      deliverable_qty: 2,
    },
  ]);

  assert.equal(formatDeliverableItemsSummary(order.lines), "5 × ITEM-1, 2 × ITEM-2");
  const promptNoReceipt = buildDeliverChatPrompt(order);
  assert.match(promptNoReceipt, /SO-0042/);
  assert.match(promptNoReceipt, /Example AG/);
  assert.match(promptNoReceipt, /5 × ITEM-1, 2 × ITEM-2/);

  const promptWithReceipt = buildDeliverChatPrompt(order, "PR-0010");
  assert.match(promptWithReceipt, /PR-0010/);
  assert.match(promptWithReceipt, /SO-0042/);
});

test("shouldRingBell only triggers when count increases after initial fetch", () => {
  assert.equal(shouldRingBell(null, 0), false);
  assert.equal(shouldRingBell(null, 3), false);
  assert.equal(shouldRingBell(0, 0), false);
  assert.equal(shouldRingBell(0, 1), true);
  assert.equal(shouldRingBell(2, 2), false);
  assert.equal(shouldRingBell(2, 4), true);
  assert.equal(shouldRingBell(4, 1), false);
});

test("EN/DE/FR locales contain all notification & deliverable backorder keys", () => {
  const requiredKeys = [
    "notificationsTitle",
    "readyToDeliver",
    "readyToDeliverTooltip",
    "viewAll",
    "deliverInChat",
    "openOrder",
    "moreLines",
    "receiptBackordersTitle",
    "receiptBackordersSubtitle",
  ];
  for (const lang of ["en", "de", "fr"]) {
    const raw = fs.readFileSync(path.join(localesDir, `${lang}.json`), "utf8");
    const data = JSON.parse(raw);
    for (const key of requiredKeys) {
      assert.equal(
        typeof data.mentions?.[key],
        "string",
        `Missing mentions.${key} in ${lang}.json`,
      );
      assert.ok(
        data.mentions[key].trim().length > 0,
        `Empty mentions.${key} in ${lang}.json`,
      );
    }
  }
});
