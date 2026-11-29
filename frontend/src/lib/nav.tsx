/**
 * Sidebar navigation registry.
 *
 * The default groups below drive the demo app's sidebar. A customer
 * deployment built on the published library can add a group, append items to
 * an existing group, or replace a group wholesale via the registration
 * helpers — without editing the sidebar component. The sidebar reads the
 * registry live (getNavGroups), so registrations made at startup show up.
 */
import type { ReactNode } from "react";
import {
  FileText,
  BarChart3,
  Database,
  Package,
  ShoppingCart,
  CreditCard,
  BookOpen,
  Settings,
  CalendarRange,
} from "lucide-react";

export interface NavItem {
  label: string;
  path: string;
  // Hide from the sidebar for non-admins (the route is admin-gated too).
  adminOnly?: boolean;
  // Hide operational write workflows from viewers and the public demo user.
  managerOnly?: boolean;
}

export interface NavGroup {
  label: string;
  icon: ReactNode;
  items: NavItem[];
  /** Start collapsed for users who haven't explicitly toggled this group yet. */
  defaultCollapsed?: boolean;
}

const DEFAULT_COLLAPSED_GROUPS = new Set<string>();

const NAV_GROUPS: NavGroup[] = [
  {
    label: "Introduction",
    icon: <BookOpen className="h-4 w-4" />,
    items: [
      { label: "Getting Started", path: "/tutorial" },
      { label: "Company Setup", path: "/setup" },
      { label: "Opening Balances", path: "/setup/opening-balances", adminOnly: true },
    ],
  },
  {
    label: "Selling",
    icon: <ShoppingCart className="h-4 w-4" />,
    items: [
      { label: "Quotation", path: "/app/quotation" },
      { label: "Proposal", path: "/app/proposal" },
      { label: "Sales Order", path: "/app/sales-order" },
      { label: "Sales Invoice", path: "/app/sales-invoice" },
      { label: "POS Invoice", path: "/app/pos-invoice" },
    ],
  },
  {
    label: "Buying",
    icon: <CreditCard className="h-4 w-4" />,
    items: [
      { label: "Purchase Order", path: "/app/purchase-order" },
      { label: "Purchase Invoice", path: "/app/purchase-invoice" },
    ],
  },
  {
    label: "Accounting",
    icon: <FileText className="h-4 w-4" />,
    items: [
      { label: "Chart of Accounts", path: "/reports/chart-of-accounts" },
      { label: "Payment Entry", path: "/app/payment-entry" },
      { label: "Journal Entry", path: "/app/journal-entry" },
      { label: "Bank Account", path: "/app/bank-account" },
      { label: "Bank Statement Import", path: "/accounting/bank-statements", managerOnly: true },
      { label: "Bank Reconciliation", path: "/accounting/bank-reconciliation", managerOnly: true },
      { label: "Bank Transaction", path: "/app/bank-transaction" },
      { label: "Budget", path: "/app/budget" },
      { label: "Subscription", path: "/app/subscription" },
    ],
  },
  {
    label: "Stock",
    icon: <Package className="h-4 w-4" />,
    items: [
      { label: "Stock Entry", path: "/app/stock-entry" },
      { label: "Stock Count", path: "/app/stock-count" },
      { label: "Stock Reservation", path: "/app/stock-reservation" },
      { label: "Consignment Withdrawal", path: "/app/consignment-withdrawal" },
      { label: "Delivery Note", path: "/app/delivery-note" },
      { label: "Purchase Receipt", path: "/app/purchase-receipt" },
    ],
  },
  {
    label: "Reports",
    icon: <BarChart3 className="h-4 w-4" />,
    items: [
      { label: "Trial Balance", path: "/reports/trial-balance" },
      { label: "Profit & Loss", path: "/reports/profit-and-loss" },
      { label: "Balance Sheet", path: "/reports/balance-sheet" },
      { label: "General Ledger", path: "/reports/general-ledger" },
      { label: "AR Aging", path: "/reports/ar-aging" },
      { label: "AP Aging", path: "/reports/ap-aging" },
      { label: "Analytics", path: "/reports/analytics" },
      { label: "Stock Balance", path: "/reports/stock-balance" },
      { label: "Stock Availability", path: "/reports/stock-availability" },
      { label: "Sales Backlog", path: "/reports/sales-backlog" },
      { label: "Purchase Backlog", path: "/reports/purchase-backlog" },
      { label: "Unbilled Deliveries", path: "/reports/unbilled-deliveries" },
      { label: "Stock by Location & Batch", path: "/reports/stock-detail" },
    ],
  },
  {
    label: "Rentals",
    icon: <CalendarRange className="h-4 w-4" />,
    items: [
      { label: "Fleet Calendar", path: "/rentals/calendar" },
      { label: "Fleet (Assets)", path: "/app/asset" },
      { label: "Reservations", path: "/app/reservation" },
    ],
  },
  {
    label: "Masters",
    icon: <Database className="h-4 w-4" />,
    items: [
      { label: "Company", path: "/masters/company" },
      { label: "Customer", path: "/masters/customer" },
      { label: "Address", path: "/masters/address" },
      { label: "Supplier", path: "/masters/supplier" },
      { label: "Item", path: "/masters/item" },
      { label: "Item Bundle", path: "/app/item-bundle" },
      { label: "Item Unit", path: "/app/item-unit" },
      { label: "Warehouse", path: "/masters/warehouse" },
      { label: "Storage Location", path: "/masters/storage-location" },
      { label: "Batch", path: "/masters/batch" },
      { label: "Serial Number", path: "/masters/serial-no" },
    ],
  },
  {
    label: "Settings",
    icon: <Settings className="h-4 w-4" />,
    items: [
      { label: "General", path: "/admin/settings" },
      { label: "Price List", path: "/app/price-list" },
      { label: "Item Price", path: "/app/item-price" },
      { label: "Pricing Rule", path: "/app/pricing-rule" },
      { label: "Users & Team", path: "/admin/users" },
      // Layouts offers print with (api/pdf_templates.py).
      { label: "PDF Templates", path: "/settings/pdf-templates" },
      // Where document numbers continue (api/number_series.py); admins set them.
      { label: "Number Ranges", path: "/settings/number-ranges", adminOnly: true },
      // Personal menu layout (hide / reorder); every signed-in user has one.
      { label: "Menu", path: "/settings/menu" },
    ],
  },
];

/** Live list the sidebar renders from. */
export function getNavGroups(): NavGroup[] {
  return NAV_GROUPS;
}

/**
 * Add a nav group, or replace an existing one with the same label. Pass
 * `index` to control placement (default: appended at the end).
 */
export function registerNavGroup(group: NavGroup, opts?: { index?: number }) {
  const existing = NAV_GROUPS.findIndex((g) => g.label === group.label);
  if (existing >= 0) {
    NAV_GROUPS[existing] = group;
    return;
  }
  if (opts?.index != null) {
    NAV_GROUPS.splice(opts.index, 0, group);
  } else {
    NAV_GROUPS.push(group);
  }
}

/** Append an item to an existing group (creating the group if absent). */
export function registerNavItem(groupLabel: string, item: NavItem) {
  const group = NAV_GROUPS.find((g) => g.label === groupLabel);
  if (group) {
    group.items.push(item);
  } else {
    NAV_GROUPS.push({ label: groupLabel, icon: null, items: [item] });
  }
}

/**
 * Mark sidebar groups (by label, including "Chats" or "Custom Analytics") to
 * start collapsed until the user explicitly opens them or visits one of their
 * routes. Keeps busy sidebars calm without hiding anything.
 */
export function setDefaultCollapsedNavGroups(labels: Iterable<string>) {
  DEFAULT_COLLAPSED_GROUPS.clear();
  const targets = new Set(labels);
  for (const label of targets) DEFAULT_COLLAPSED_GROUPS.add(label);
  for (const group of NAV_GROUPS) {
    group.defaultCollapsed = targets.has(group.label);
  }
}

export function isNavGroupDefaultCollapsed(label: string): boolean {
  if (DEFAULT_COLLAPSED_GROUPS.has(label)) return true;
  return !!NAV_GROUPS.find((g) => g.label === label)?.defaultCollapsed;
}
