export interface DeliverableBackorderLine {
  sales_order: string;
  customer?: string | null;
  customer_name?: string | null;
  delivery_date?: string | null;
  item_code: string;
  item_name?: string | null;
  warehouse?: string | null;
  open_qty: number;
  deliverable_qty: number;
}

export interface DeliverableOrderGroup {
  sales_order: string;
  customer: string;
  customer_name: string;
  delivery_date: string | null;
  lines: DeliverableBackorderLine[];
  total_deliverable_qty: number;
  total_open_qty: number;
}

const roundQty = (value: number) => Math.round(value * 1_000_000) / 1_000_000;

/**
 * Group flat `sales-backlog` deliverable rows by Sales Order while preserving
 * the server's earliest-due-date ordering.
 */
export function groupDeliverableBackorders(
  rows: readonly DeliverableBackorderLine[] | null | undefined,
): DeliverableOrderGroup[] {
  if (!rows?.length) return [];
  const byOrder = new Map<string, DeliverableOrderGroup>();
  for (const row of rows) {
    const deliverable = Number(row?.deliverable_qty ?? 0);
    if (!row?.sales_order || !(deliverable > 0)) continue;
    const open = Number(row.open_qty ?? deliverable);
    const deliveryDate = row.delivery_date ? String(row.delivery_date).slice(0, 10) : null;
    const existing = byOrder.get(row.sales_order);
    if (existing) {
      existing.lines.push(row);
      existing.total_deliverable_qty = roundQty(existing.total_deliverable_qty + deliverable);
      existing.total_open_qty = roundQty(existing.total_open_qty + open);
      if (deliveryDate && (!existing.delivery_date || deliveryDate < existing.delivery_date)) {
        existing.delivery_date = deliveryDate;
      }
    } else {
      const customer = String(row.customer || "");
      byOrder.set(row.sales_order, {
        sales_order: row.sales_order,
        customer,
        customer_name: String(row.customer_name || customer),
        delivery_date: deliveryDate,
        lines: [row],
        total_deliverable_qty: roundQty(deliverable),
        total_open_qty: roundQty(open),
      });
    }
  }
  return Array.from(byOrder.values());
}

/** Compact item summary like `5 × ITEM-001, 2 × ITEM-002`. */
export function formatDeliverableItemsSummary(
  lines: readonly DeliverableBackorderLine[],
): string {
  return lines
    .map((line) => `${roundQty(Number(line.deliverable_qty ?? 0))} × ${line.item_code}`)
    .join(", ");
}

/** Build a ready-to-send chat prompt for creating a Delivery Note from a waiting Sales Order. */
export function buildDeliverChatPrompt(
  order: DeliverableOrderGroup,
  receiptName?: string,
): string {
  const items = formatDeliverableItemsSummary(order.lines);
  const customerPart = order.customer_name ? ` (${order.customer_name})` : "";
  if (receiptName) {
    return `Create a Delivery Note for Sales Order ${order.sales_order}${customerPart} for the deliverable backorder items just received on ${receiptName}: ${items}.`;
  }
  return `Create a Delivery Note for Sales Order ${order.sales_order}${customerPart} for the deliverable backorder items: ${items}.`;
}

/** Whether a notification bell should play its attention ring animation for a count transition. */
export function shouldRingBell(previousCount: number | null, nextCount: number): boolean {
  if (previousCount === null) return false;
  return nextCount > previousCount;
}
