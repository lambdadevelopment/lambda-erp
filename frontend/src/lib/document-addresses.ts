/**
 * Pure state helpers and types for the unified sales-document address block.
 *
 * Keeps all four DB columns (`billing_address`, `billing_address_display`,
 * `shipping_address`, `shipping_address_display`) compatible with
 * `lambda_erp/addresses.py` (`resolve_document_addresses`,
 * `list_customer_addresses`) without any backend changes.
 */

export const ADDRESS_FIELD_NAMES = new Set([
  "billing_address",
  "billing_address_display",
  "shipping_address",
  "shipping_address_display",
]);

export type AddressKind = "billing" | "shipping";

export interface SavedAddress {
  address: string;
  label?: string | null;
  title?: string | null;
  text: string;
  for_invoices: boolean;
  for_deliveries: boolean;
  default_invoice: boolean;
  default_delivery: boolean;
  disabled: boolean;
  instructions?: string | null;
}

export interface UsedAddress {
  text: string;
  times: number;
  last_used?: string | null;
  last_document?: { doctype: string; name: string } | null;
}

export interface AddressBook {
  customer?: string;
  customer_name?: string;
  saved: SavedAddress[];
  used_delivery_addresses: UsedAddress[];
  used_invoice_addresses: UsedAddress[];
}

export interface AddressPairValues {
  billing_address?: string | null;
  billing_address_display?: string | null;
  shipping_address?: string | null;
  shipping_address_display?: string | null;
}

export type AddressStatus = "default" | "linked" | "modified" | "one-off";

export function normalizeAddressText(text?: string | null): string {
  return (text ?? "").replace(/\s+/g, " ").trim().toLowerCase();
}

export function sameAddressText(a?: string | null, b?: string | null): boolean {
  return normalizeAddressText(a) === normalizeAddressText(b);
}

export function firstAddressLine(text?: string | null): string {
  const lines = (text ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  return lines[0] ?? "";
}

/**
 * Detect which address pairs a doctype defines (after access-profile filtering).
 * Always orders Invoice Address ("billing") left and Delivery Address ("shipping") right.
 */
export function detectAddressKinds(fields: ReadonlyArray<{ name: string }>): AddressKind[] {
  const names = new Set(fields.map((f) => f.name));
  const kinds: AddressKind[] = [];
  if (names.has("billing_address") && names.has("billing_address_display")) {
    kinds.push("billing");
  }
  if (names.has("shipping_address") && names.has("shipping_address_display")) {
    kinds.push("shipping");
  }
  return kinds;
}

/** Field names owned by DocumentAddresses for the active address kinds. */
export function addressFieldsForKinds(kinds: ReadonlyArray<AddressKind>): Set<string> {
  const out = new Set<string>();
  for (const kind of kinds) {
    out.add(`${kind}_address`);
    out.add(`${kind}_address_display`);
  }
  return out;
}

/** Classify the current state of one address slot (billing or shipping). */
export function getAddressStatus(
  link?: string | null,
  display?: string | null,
  savedMatch?: SavedAddress,
): AddressStatus {
  const trimmedLink = (link ?? "").trim();
  const trimmedDisplay = (display ?? "").trim();
  if (trimmedLink) {
    if (trimmedDisplay && savedMatch && !sameAddressText(trimmedDisplay, savedMatch.text)) {
      return "modified";
    }
    return "linked";
  }
  if (trimmedDisplay) {
    return "one-off";
  }
  return "default";
}

export function filterSavedAddresses(
  saved: ReadonlyArray<SavedAddress> | undefined,
  kind: AddressKind,
  query = "",
): SavedAddress[] {
  const needle = query.trim().toLocaleLowerCase();
  return (saved ?? []).filter((a) => {
    if (a.disabled) return false;
    if (kind === "billing" ? !a.for_invoices : !a.for_deliveries) return false;
    if (!needle) return true;
    const haystack = [a.label, a.address, a.title, a.text, a.instructions]
      .filter(Boolean)
      .join(" ")
      .toLocaleLowerCase();
    return haystack.includes(needle);
  });
}

export function filterUsedAddresses(
  book: AddressBook | undefined,
  kind: AddressKind,
  query = "",
): UsedAddress[] {
  const entries =
    kind === "billing"
      ? book?.used_invoice_addresses ?? []
      : book?.used_delivery_addresses ?? [];
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return entries;
  return entries.filter((u) => {
    const haystack = [u.text, u.last_document?.name, u.last_used]
      .filter(Boolean)
      .join(" ")
      .toLocaleLowerCase();
    return haystack.includes(needle);
  });
}

// ---------------------------------------------------------------------------
// State transitions (compatible with lambda_erp/addresses.py)
// ---------------------------------------------------------------------------

/** Pick a saved Address master: sets link and live-previews formatted text immediately. */
export function pickSavedAddress(
  kind: AddressKind,
  address: SavedAddress,
): Partial<AddressPairValues> {
  return {
    [`${kind}_address`]: address.address,
    [`${kind}_address_display`]: address.text,
  };
}

/** Pick an earlier one-off address: clears link and copies printed text. */
export function pickUsedAddress(
  kind: AddressKind,
  used: UsedAddress,
): Partial<AddressPairValues> {
  return {
    [`${kind}_address`]: "",
    [`${kind}_address_display`]: used.text,
  };
}

/** Restore a linked address's printed text from the saved Address master. */
export function resetToSavedAddress(
  kind: AddressKind,
  link: string,
  savedMatch?: SavedAddress,
): Partial<AddressPairValues> {
  return {
    [`${kind}_address`]: link,
    [`${kind}_address_display`]: savedMatch?.text ?? "",
  };
}

/** Reset to customer default (empty link + display -> resolved on save). */
export function useCustomerDefault(kind: AddressKind): Partial<AddressPairValues> {
  return {
    [`${kind}_address`]: "",
    [`${kind}_address_display`]: "",
  };
}

/**
 * Start entering a one-off address: clears the saved-address link.
 * If previously linked to a saved address, clears the old snapshot text too
 * so the editor opens ready for a new address.
 */
export function startOneOffAddress(
  kind: AddressKind,
  currentLink?: string | null,
): Partial<AddressPairValues> {
  if ((currentLink ?? "").trim()) {
    return {
      [`${kind}_address`]: "",
      [`${kind}_address_display`]: "",
    };
  }
  return {
    [`${kind}_address`]: "",
  };
}

/** Clear all address fields present on a document when the customer changes on a draft. */
export function clearDocumentAddresses(
  fields: ReadonlyArray<{ name: string }>,
): Record<string, string> {
  const patch: Record<string, string> = {};
  for (const f of fields) {
    if (ADDRESS_FIELD_NAMES.has(f.name)) {
      patch[f.name] = "";
    }
  }
  return patch;
}
