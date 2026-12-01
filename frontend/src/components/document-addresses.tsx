// Unified Invoice + Delivery Address block for sales documents (Quotation,
// Sales Order, Delivery Note, Sales Invoice, and any plugin doctype that
// defines billing_address/billing_address_display and/or
// shipping_address/shipping_address_display).
//
// Keeps the four DB columns unchanged and delegates saved/previously-used
// lookup to the existing `list_customer_addresses` action (lambda_erp/addresses.py).
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import {
  Check,
  ChevronDown,
  MapPin,
  Pencil,
  RotateCcw,
  Search,
} from "lucide-react";
import { api } from "@/api/client";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useAccess } from "@/lib/access";
import { backStateHere } from "@/lib/back-to";
import {
  ADDRESS_FIELD_NAMES,
  type AddressBook,
  type AddressKind,
  type AddressPairValues,
  type SavedAddress,
  type UsedAddress,
  filterSavedAddresses,
  filterUsedAddresses,
  firstAddressLine,
  getAddressStatus,
  pickSavedAddress,
  pickUsedAddress,
  resetToSavedAddress,
  sameAddressText,
  startOneOffAddress,
  useCustomerDefault,
} from "@/lib/document-addresses";

export {
  ADDRESS_FIELD_NAMES,
  addressFieldsForKinds,
  clearDocumentAddresses,
  detectAddressKinds,
  filterSavedAddresses,
  filterUsedAddresses,
  firstAddressLine,
  getAddressStatus,
  normalizeAddressText,
  pickSavedAddress,
  pickUsedAddress,
  resetToSavedAddress,
  sameAddressText,
  startOneOffAddress,
  useCustomerDefault,
} from "@/lib/document-addresses";
export type {
  AddressBook,
  AddressKind,
  AddressPairValues,
  AddressStatus,
  SavedAddress,
  UsedAddress,
} from "@/lib/document-addresses";

export interface DocumentAddressesProps {
  customer?: string | null;
  values: AddressPairValues;
  readOnly: boolean;
  /** Which address columns to render (defaults to ["billing", "shipping"]). */
  kinds?: AddressKind[];
  /** Optional label overrides from doctype field definitions. */
  labels?: Partial<Record<AddressKind, string>>;
  /** Atomically patch one or more address fields on the document form. */
  onChange: (patch: Partial<AddressPairValues>) => void;
  /** Optional preloaded address book (skips fetch when provided). */
  initialBook?: AddressBook;
}

const DEFAULT_KINDS: AddressKind[] = ["billing", "shipping"];

function AddressIdBadge({
  link,
  label,
  canOpenAddress,
}: {
  link: string;
  label?: string | null;
  canOpenAddress: boolean;
}) {
  const location = useLocation();
  const text = label && label !== link ? `${label} (${link})` : link;
  if (canOpenAddress) {
    return (
      <Link
        to={`/masters/address/${encodeURIComponent(link)}`}
        state={backStateHere(location)}
        title={link}
        className="inline-flex max-w-[15rem] items-center truncate rounded-full bg-surface-subtle px-2 py-0.5 text-xs font-medium text-sky-600 ring-1 ring-inset ring-line transition-colors hover:text-sky-800 hover:underline"
      >
        {text}
      </Link>
    );
  }
  return (
    <Badge variant="secondary" className="max-w-[15rem] truncate">
      <span title={link} className="truncate">{text}</span>
    </Badge>
  );
}

function ReadOnlyAddressCard({
  kind,
  title,
  link,
  display,
  canOpenAddress,
}: {
  kind: AddressKind;
  title: string;
  link: string;
  display: string;
  canOpenAddress: boolean;
}) {
  const { t } = useTranslation();
  return (
    <section
      data-address-kind={kind}
      className="flex flex-col rounded-lg bg-surface p-4 ring-1 ring-line"
    >
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-sm font-medium text-fg">{title}</h4>
        {link && (
          <AddressIdBadge link={link} canOpenAddress={canOpenAddress} />
        )}
      </div>
      {display.trim() ? (
        <p className="whitespace-pre-line text-sm leading-relaxed text-fg">
          {display}
        </p>
      ) : (
        <p className="text-sm italic text-fg-muted">
          {t("documentAddresses.customerMainFallback", {
            defaultValue: "Customer main address",
          })}
        </p>
      )}
    </section>
  );
}

function EditableAddressCard({
  kind,
  title,
  customer,
  link,
  display,
  book,
  bookLoading,
  bookError,
  canOpenAddress,
  onChange,
}: {
  kind: AddressKind;
  title: string;
  customer: string;
  link: string;
  display: string;
  book?: AddressBook;
  bookLoading: boolean;
  bookError: unknown;
  canOpenAddress: boolean;
  onChange: (patch: Partial<AddressPairValues>) => void;
}) {
  const { t } = useTranslation();
  const [pickerOpen, setPickerOpen] = useState(false);
  const [query, setQuery] = useState("");
  // null = automatic (auto-open for modified/one-off addresses);
  // boolean = explicit user override.
  const [editingOverride, setEditingOverride] = useState<boolean | null>(null);
  const [focusEditor, setFocusEditor] = useState(false);
  const pickerRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    setPickerOpen(false);
    setQuery("");
    setEditingOverride(null);
  }, [customer]);

  useEffect(() => {
    if (!pickerOpen) {
      setQuery("");
      return;
    }
    const onDown = (e: MouseEvent) => {
      if (pickerRef.current && !pickerRef.current.contains(e.target as Node)) {
        setPickerOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPickerOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [pickerOpen]);

  const savedMatch = useMemo<SavedAddress | undefined>(
    () => (link ? book?.saved.find((a) => a.address === link) : undefined),
    [book?.saved, link],
  );

  const status = getAddressStatus(link, display, savedMatch);
  const isEditing =
    editingOverride ?? (status === "modified" || status === "one-off");

  useEffect(() => {
    if (focusEditor && isEditing) {
      textareaRef.current?.focus();
      setFocusEditor(false);
    }
  }, [focusEditor, isEditing]);

  const allSaved = useMemo(
    () => filterSavedAddresses(book?.saved, kind),
    [book?.saved, kind],
  );
  const allUsed = useMemo(
    () => filterUsedAddresses(book, kind),
    [book, kind],
  );
  const totalOptions = allSaved.length + allUsed.length;
  const filteredSaved = useMemo(
    () => (query.trim() ? filterSavedAddresses(book?.saved, kind, query) : allSaved),
    [allSaved, book?.saved, kind, query],
  );
  const filteredUsed = useMemo(
    () => (query.trim() ? filterUsedAddresses(book, kind, query) : allUsed),
    [allUsed, book, kind, query],
  );

  const canResetToSaved =
    !!link && !!savedMatch && !sameAddressText(display, savedMatch.text);

  const handlePickSaved = (address: SavedAddress) => {
    onChange(pickSavedAddress(kind, address));
    setPickerOpen(false);
    setEditingOverride(false);
  };

  const handlePickUsed = (used: UsedAddress) => {
    onChange(pickUsedAddress(kind, used));
    setPickerOpen(false);
    setEditingOverride(false);
  };

  const handleUseDefault = () => {
    onChange(useCustomerDefault(kind));
    setPickerOpen(false);
    setEditingOverride(false);
  };

  const handleEnterOneOff = () => {
    onChange(startOneOffAddress(kind, link));
    setPickerOpen(false);
    setEditingOverride(true);
    setFocusEditor(true);
  };

  const handleResetToSaved = () => {
    onChange(resetToSavedAddress(kind, link, savedMatch));
    setEditingOverride(false);
  };

  return (
    <section
      data-address-kind={kind}
      className="flex flex-col rounded-lg bg-surface p-4 ring-1 ring-line"
    >
      {/* Card header */}
      <div className="mb-2.5 flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <h4 className="text-sm font-medium text-fg">{title}</h4>
            {link && (
              <AddressIdBadge
                link={link}
                label={savedMatch?.label}
                canOpenAddress={canOpenAddress}
              />
            )}
            {status === "modified" && (
              <Badge variant="warning">
                {t("documentAddresses.modifiedForDoc", {
                  defaultValue: "Modified for this document",
                })}
              </Badge>
            )}
            {status === "one-off" && (
              <Badge variant="default">
                {t("documentAddresses.oneOff", {
                  defaultValue: "One-off address",
                })}
              </Badge>
            )}
          </div>
        </div>

        {/* Actions: Change/Pick popover + Edit text toggle */}
        <div className="flex shrink-0 items-center gap-1">
          <div className="relative" ref={pickerRef}>
            <Button
              variant="secondary"
              size="sm"
              className="h-7 gap-1 px-2.5 text-xs"
              aria-expanded={pickerOpen}
              onClick={() => setPickerOpen((o) => !o)}
            >
              {t("documentAddresses.change", { defaultValue: "Change" })}
              <ChevronDown className="h-3.5 w-3.5 text-fg-muted" />
            </Button>

            {pickerOpen && (
              <div
                role="dialog"
                aria-label={title}
                className="absolute right-0 top-full z-30 mt-1.5 flex max-h-[26rem] w-80 max-w-[calc(100vw-2rem)] flex-col rounded-lg border border-line bg-surface shadow-card-hover sm:w-96"
              >
                {totalOptions > 6 && (
                  <div className="border-b border-line p-2">
                    <div className="relative">
                      <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-fg-muted" />
                      <input
                        type="search"
                        autoFocus={
                          typeof window !== "undefined" &&
                          !window.matchMedia?.("(pointer: coarse)").matches
                        }
                        value={query}
                        onChange={(e) => setQuery(e.target.value)}
                        placeholder={t("documentAddresses.searchPlaceholder", {
                          defaultValue: "Filter addresses…",
                        })}
                        className="w-full rounded-md border border-line bg-surface py-1.5 pl-8 pr-2 text-xs text-fg placeholder:text-fg-muted focus:border-brand focus:outline-none focus:ring-2 focus:ring-brand/20"
                      />
                    </div>
                  </div>
                )}

                <div className="overflow-y-auto p-2 space-y-3">
                  {bookLoading ? (
                    <p className="px-2 py-2 text-xs text-fg-muted">
                      {t("common.loading")}
                    </p>
                  ) : bookError ? (
                    <p className="px-2 py-2 text-xs text-rose-600">
                      {String(bookError)}
                    </p>
                  ) : (
                    <>
                      {/* Section A: Saved addresses */}
                      <div>
                        <div className="px-2 pb-1 text-[11px] font-medium uppercase tracking-wide text-fg-muted">
                          {t("documentAddresses.savedSection", {
                            defaultValue: "Saved addresses",
                          })}
                        </div>
                        {filteredSaved.length === 0 && !query.trim() ? (
                          <p className="px-2 py-1 text-xs text-fg-muted">
                            {t("documentAddresses.noneSaved", {
                              defaultValue: "No saved addresses.",
                            })}
                          </p>
                        ) : (
                          <div className="space-y-0.5">
                            {filteredSaved.map((a) => {
                              const isDefault =
                                kind === "billing"
                                  ? a.default_invoice
                                  : a.default_delivery;
                              const isSelected = link === a.address;
                              const preview = firstAddressLine(a.text);
                              return (
                                <button
                                  key={a.address}
                                  type="button"
                                  onClick={() => handlePickSaved(a)}
                                  className="flex w-full items-start justify-between gap-2 rounded-md px-2.5 py-2 text-left transition-colors hover:bg-surface-subtle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/30"
                                >
                                  <div className="min-w-0 flex-1">
                                    <div className="flex flex-wrap items-center gap-1.5">
                                      <span className="truncate text-xs font-medium text-fg">
                                        {a.label || a.address}
                                      </span>
                                      {isDefault && (
                                        <Badge variant="secondary" className="px-1.5 py-0 text-[10px]">
                                          {t("documentAddresses.defaultTag", {
                                            defaultValue: "Default",
                                          })}
                                        </Badge>
                                      )}
                                    </div>
                                    {preview && (
                                      <div className="truncate text-xs text-fg-muted">
                                        {preview}
                                      </div>
                                    )}
                                    {a.instructions && (
                                      <div className="mt-0.5 truncate text-[11px] italic text-fg-muted/80">
                                        {a.instructions}
                                      </div>
                                    )}
                                  </div>
                                  {isSelected && (
                                    <Check className="mt-0.5 h-4 w-4 shrink-0 text-brand" />
                                  )}
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </div>

                      {/* Section B: Earlier one-off addresses */}
                      {filteredUsed.length > 0 && (
                        <div className="border-t border-line pt-2">
                          <div className="px-2 pb-1 text-[11px] font-medium uppercase tracking-wide text-fg-muted">
                            {t("documentAddresses.usedSection", {
                              defaultValue: "Earlier one-off addresses",
                            })}
                          </div>
                          <div className="space-y-0.5">
                            {filteredUsed.map((u, idx) => {
                              const isSelected =
                                !link && sameAddressText(display, u.text);
                              return (
                                <button
                                  key={`${idx}-${u.last_document?.name ?? ""}`}
                                  type="button"
                                  onClick={() => handlePickUsed(u)}
                                  className="flex w-full items-start justify-between gap-2 rounded-md px-2.5 py-2 text-left transition-colors hover:bg-surface-subtle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/30"
                                >
                                  <div className="min-w-0 flex-1">
                                    <div className="line-clamp-2 whitespace-pre-line text-xs text-fg">
                                      {u.text}
                                    </div>
                                    <div className="mt-0.5 text-[11px] text-fg-muted">
                                      {t("documentAddresses.usedTimes", {
                                        defaultValue:
                                          "{{count}}× used, last {{date}} ({{document}})",
                                        count: u.times,
                                        date: u.last_used ?? "–",
                                        document: u.last_document?.name ?? "",
                                      })}
                                    </div>
                                  </div>
                                  {isSelected && (
                                    <Check className="mt-0.5 h-4 w-4 shrink-0 text-brand" />
                                  )}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      )}

                      {query.trim() &&
                        filteredSaved.length === 0 &&
                        filteredUsed.length === 0 && (
                          <p className="px-2 py-2 text-xs text-fg-muted">
                            {t("documentAddresses.noMatches", {
                              defaultValue: "No matching addresses.",
                            })}
                          </p>
                        )}
                    </>
                  )}
                </div>

                {/* Picker footer actions */}
                <div className="flex flex-wrap items-center justify-between gap-1.5 rounded-b-lg border-t border-line bg-surface-subtle/50 p-2">
                  <button
                    type="button"
                    onClick={handleUseDefault}
                    className="rounded-md px-2 py-1 text-xs font-medium text-fg-muted transition-colors hover:bg-surface hover:text-fg"
                  >
                    {t("documentAddresses.useCustomerDefault", {
                      defaultValue: "Use customer default",
                    })}
                  </button>
                  <button
                    type="button"
                    onClick={handleEnterOneOff}
                    className="rounded-md px-2 py-1 text-xs font-medium text-brand transition-colors hover:bg-brand/10"
                  >
                    {t("documentAddresses.enterOneOff", {
                      defaultValue: "Enter one-off address",
                    })}
                  </button>
                </div>
              </div>
            )}
          </div>

          <Button
            variant="ghost"
            size="sm"
            className="h-7 gap-1 px-2 text-xs"
            onClick={() => {
              setPickerOpen(false);
              setEditingOverride(!isEditing);
              if (!isEditing) setFocusEditor(true);
            }}
          >
            <Pencil className="h-3 w-3" />
            {isEditing
              ? t("documentAddresses.doneEditing", { defaultValue: "Done" })
              : t("documentAddresses.editForDocument", {
                  defaultValue: "Edit text",
                })}
          </Button>
        </div>
      </div>

      {/* Card body */}
      {isEditing ? (
        <div className="space-y-2">
          <textarea
            ref={textareaRef}
            rows={5}
            aria-label={title}
            placeholder={t("documentAddresses.editorPlaceholder", {
              defaultValue: "Enter recipient, street, ZIP, city…",
            })}
            className="block w-full rounded-lg bg-surface px-3 py-2 text-sm leading-relaxed text-fg ring-1 ring-line transition-all placeholder:text-fg-muted/70 focus:outline-none focus:ring-2 focus:ring-brand/30"
            value={display}
            onChange={(e) =>
              onChange({ [`${kind}_address_display`]: e.target.value })
            }
          />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-fg-muted">
              {t("documentAddresses.editorHint", {
                defaultValue:
                  "Department and delivery / STOP codes belong here so they print on PDFs.",
              })}
            </p>
            {canResetToSaved && (
              <Button
                variant="ghost"
                size="sm"
                className="h-7 shrink-0 gap-1 px-2 text-xs text-fg"
                onClick={handleResetToSaved}
              >
                <RotateCcw className="h-3 w-3" />
                {t("documentAddresses.resetToSaved", {
                  defaultValue: "Reset to saved address",
                })}
              </Button>
            )}
          </div>
          {savedMatch?.instructions && (
            <p className="rounded-md bg-surface-subtle px-2.5 py-1.5 text-xs text-fg-muted">
              {savedMatch.instructions}
            </p>
          )}
        </div>
      ) : (
        <div className="space-y-2">
          {display.trim() ? (
            <p className="whitespace-pre-line text-sm leading-relaxed text-fg">
              {display}
            </p>
          ) : (
            <p className="text-sm italic text-fg-muted">
              {t("documentAddresses.defaultOnSave", {
                defaultValue: "Customer default — resolved on save",
              })}
            </p>
          )}
          {savedMatch?.instructions && (
            <p className="rounded-md bg-surface-subtle px-2.5 py-1.5 text-xs text-fg-muted">
              {savedMatch.instructions}
            </p>
          )}
        </div>
      )}
    </section>
  );
}

export function DocumentAddresses({
  customer,
  values,
  readOnly,
  kinds = DEFAULT_KINDS,
  labels,
  onChange,
  initialBook,
}: DocumentAddressesProps) {
  const { t } = useTranslation();
  const access = useAccess();
  const canOpenAddress = access.canOpenType("address");
  const trimmedCustomer = (customer ?? "").trim();

  const bookQuery = useQuery({
    queryKey: ["customer-addresses", trimmedCustomer],
    queryFn: () =>
      api.runAction("list_customer_addresses", {
        customer: trimmedCustomer,
      }) as Promise<AddressBook>,
    enabled: !readOnly && !!trimmedCustomer && !initialBook,
    staleTime: 60 * 1000,
  });

  const book = initialBook ?? bookQuery.data;

  if (kinds.length === 0) return null;

  const titleFor = (kind: AddressKind) => {
    const fallback = kind === "billing" ? "Invoice Address" : "Delivery Address";
    const raw = labels?.[kind] ?? fallback;
    return t(`fields.${raw}`, { defaultValue: raw });
  };

  const gridClass =
    kinds.length > 1
      ? "mt-4 grid grid-cols-1 gap-4 md:grid-cols-2"
      : "mt-4 grid grid-cols-1 gap-4";

  if (readOnly) {
    return (
      <div className={gridClass} data-testid="document-addresses">
        {kinds.map((kind) => (
          <ReadOnlyAddressCard
            key={kind}
            kind={kind}
            title={titleFor(kind)}
            link={String(values[`${kind}_address`] ?? "").trim()}
            display={String(values[`${kind}_address_display`] ?? "")}
            canOpenAddress={canOpenAddress}
          />
        ))}
      </div>
    );
  }

  if (!trimmedCustomer) {
    return (
      <div
        className="mt-4 flex items-center gap-2 rounded-lg bg-surface-subtle/50 px-4 py-3 text-sm text-fg-muted ring-1 ring-line"
        data-testid="document-addresses"
      >
        <MapPin className="h-4 w-4 shrink-0 text-fg-muted" />
        <span>
          {t("documentAddresses.selectCustomerHint", {
            defaultValue: "Select a customer to choose or enter addresses.",
          })}
        </span>
      </div>
    );
  }

  return (
    <div className={gridClass} data-testid="document-addresses">
      {kinds.map((kind) => (
        <EditableAddressCard
          key={kind}
          kind={kind}
          title={titleFor(kind)}
          customer={trimmedCustomer}
          link={String(values[`${kind}_address`] ?? "").trim()}
          display={String(values[`${kind}_address_display`] ?? "")}
          book={book}
          bookLoading={!initialBook && bookQuery.isLoading}
          bookError={!initialBook ? bookQuery.error : null}
          canOpenAddress={canOpenAddress}
          onChange={onChange}
        />
      ))}
    </div>
  );
}
