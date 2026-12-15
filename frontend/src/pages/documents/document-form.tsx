import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { createPortal } from "react-dom";
import { Link, useParams, useNavigate, useLocation } from "react-router-dom";
import { backStateHere } from "@/lib/back-to";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "@/api/client";
import { useAuth } from "@/contexts/auth-context";
import { visibleDoctypeConfig } from "@/lib/access";
import { getDoctypeConfig, type FieldDef, type ChildTableDef } from "@/lib/doctypes";
import { usePageTitle } from "@/lib/use-page-title";
import { PdfButton } from "@/components/document/pdf-button";
import { StockSuggestInput } from "@/components/document/stock-suggest-input";
import { StatusBadge } from "@/components/document/status-badge";
import { DocPager } from "@/components/document/doc-pager";
import { SaveButton } from "@/components/ui/save-button";
import { useUnsavedChanges } from "@/lib/use-unsaved-changes";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { formatCurrency, formatDate, formatLocalDate, formatNumber, flt } from "@/lib/utils";
import { HintTooltip } from "@/components/ui/hint-tooltip";
import { NotesMarkupHelp } from "@/components/ui/notes-markup-help";
import { RecordNotes, RecordNotesLink } from "@/components/record-notes";
import { RecordAttachments } from "@/components/record-attachments";
import { OrderLineProgress } from "@/components/order-line-progress";
import {
  DocumentAddresses,
  addressFieldsForKinds,
  clearDocumentAddresses,
  detectAddressKinds,
} from "@/components/document-addresses";
import { useCurrencies } from "@/hooks/use-currencies";
import {
  PDF_TEMPLATE_DOCTYPES, pdfTemplateDoctype, usePdfTemplates, usePdfTextDefaults,
} from "@/hooks/use-pdf-templates";
import { useBaseCurrency } from "@/hooks/use-base-currency";
import { useTranslation } from "react-i18next";
import { ArrowUpRight, MessageSquare, PackageCheck, Printer, X } from "lucide-react";
import {
  buildDeliverChatPrompt,
  groupDeliverableBackorders,
  type DeliverableBackorderLine,
} from "@/lib/deliverable-backorders";

const STOCK_MOVING_DOCTYPES = new Set([
  "purchase-receipt",
  "stock-entry",
  "purchase-invoice",
  "delivery-note",
  "sales-invoice",
  "pos-invoice",
  "consignment-withdrawal",
]);

// ---------------------------------------------------------------------------
// Link resolution — where does clicking "customer" / "account" / etc. lead?
// ---------------------------------------------------------------------------

// Link doctypes that have a real MasterForm page. Anything else falls through
// to a special route (Account → GL report) or renders as plain text.
const LINKABLE_MASTERS = new Set([
  "customer",
  "supplier",
  "item",
  "warehouse",
  "address",
]);

export function linkRefHref(linkDoctype: string | undefined | null, value: string): string | null {
  if (!linkDoctype || !value) return null;
  if (LINKABLE_MASTERS.has(linkDoctype)) {
    return `/masters/${linkDoctype}/${encodeURIComponent(value)}`;
  }
  if (linkDoctype === "price-list") return `/app/price-list/${encodeURIComponent(value)}`;
  if (linkDoctype === "account") {
    // No standalone Account page — deep-link into the GL report pre-filtered
    // to this account, which is what users actually want to see.
    return `/reports/general-ledger?account=${encodeURIComponent(value)}`;
  }
  if (getDoctypeConfig(linkDoctype)) {
    return `/app/${linkDoctype}/${encodeURIComponent(value)}`;
  }
  // cost_center / company / anything else: no destination yet.
  return null;
}

// ---------------------------------------------------------------------------
// FieldLabel -- label with optional hint tooltip
// ---------------------------------------------------------------------------

// The `remarks` field prints on the customer/supplier PDF; say so right at the
// label so nobody mistakes it for the internal notes card further down.
function PrintedBadge() {
  const { t } = useTranslation();
  return (
    <span className="ml-2 inline-flex items-center gap-1 rounded-full bg-amber-50 px-2 py-0.5 align-middle text-xs font-normal text-amber-800 ring-1 ring-amber-200">
      <Printer size={11} />
      {t("recordNotes.printedBadge")}
    </span>
  );
}

function FieldLabel({ label, hint, extra }: { label: string; hint?: string; extra?: React.ReactNode }) {
  return (
    <label className="mb-1.5 block text-sm font-medium text-fg">
      {label}
      {hint && <HintTooltip text={hint} />}
      {extra}
    </label>
  );
}

// ---------------------------------------------------------------------------
// LinkField -- simple search-as-you-type select for master data
// ---------------------------------------------------------------------------

function LinkField({
  field,
  value,
  onChange,
  disabled,
  hideLabel,
}: {
  field: FieldDef;
  value: string;
  onChange: (v: string) => void;
  disabled?: boolean;
  hideLabel?: boolean;
}) {
  const [query, setQuery] = useState(value ?? "");
  const [open, setOpen] = useState(false);
  // The dropdown is portaled to <body> so it isn't clipped by the line-items
  // table's overflow-x-auto scroll container; we track the input's viewport
  // rect to position it (and follow it on scroll/resize).
  const wrapRef = useRef<HTMLDivElement>(null);
  const [menuRect, setMenuRect] = useState<{ top: number; left: number; width: number } | null>(null);

  const { data: options } = useQuery({
    queryKey: ["link-search", field.linkDoctype, query],
    queryFn: () => api.searchLink(field.linkDoctype!, query),
    enabled: !!field.linkDoctype && open,
  });

  useEffect(() => {
    setQuery(value ?? "");
  }, [value]);

  useEffect(() => {
    if (!open) return;
    const update = () => {
      const el = wrapRef.current;
      if (el) {
        const r = el.getBoundingClientRect();
        setMenuRect({ top: r.bottom, left: r.left, width: Math.max(r.width, 220) });
      }
    };
    update();
    // capture=true so scrolling any ancestor (the table's scroller) repositions it.
    window.addEventListener("scroll", update, true);
    window.addEventListener("resize", update);
    return () => {
      window.removeEventListener("scroll", update, true);
      window.removeEventListener("resize", update);
    };
  }, [open]);

  if (disabled) {
    return (
      <div>
        {!hideLabel && <label className="mb-1.5 block text-sm font-medium text-fg">{field.label}</label>}
        <p className="py-2 text-sm text-fg">{value || "-"}</p>
      </div>
    );
  }

  return (
    <div className="relative" ref={wrapRef}>
      <Input
        label={hideLabel ? undefined : field.label}
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setTimeout(() => setOpen(false), 200)}
      />
      {open && options && options.length > 0 && menuRect && createPortal(
        <ul
          className="fixed z-50 mt-1 max-h-40 overflow-auto rounded-lg bg-surface ring-1 ring-line shadow-card-hover"
          style={{ top: menuRect.top, left: menuRect.left, width: menuRect.width }}
        >
          {options.map((opt: any) => (
            <li
              key={opt.name}
              className="cursor-pointer px-3 py-2 text-sm text-fg transition-colors hover:bg-surface-subtle"
              onMouseDown={() => {
                onChange(opt.name);
                setQuery(opt.name);
                setOpen(false);
              }}
            >
              {opt.name}
            </li>
          ))}
        </ul>,
        document.body,
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// FieldRenderer
// ---------------------------------------------------------------------------

function FieldRenderer({
  field,
  value,
  onChange,
  readOnly,
  rowData,
  hideLabel,
  currency = "USD",
  doctype,
  parentData,
}: {
  field: FieldDef;
  value: any;
  onChange: (v: any) => void;
  readOnly: boolean;
  rowData?: Record<string, any>;
  /** Doctype slug — scopes hint translation keys (hints.<slug>.<field>). */
  doctype?: string;
  /** Suppress the in-cell field label. Used by ChildTableEditor where the
   *  table column header already shows the label — repeating it inside
   *  every row makes mobile cells taller and wider than they need to be. */
  hideLabel?: boolean;
  /** The document's currency, so amounts render with the right symbol
   *  (€/£/¥…) instead of always $. */
  currency?: string;
  /** The document a line belongs to (its warehouse, for line suggestions). */
  parentData?: Record<string, any>;
}) {
  const { t } = useTranslation();
  const isDisabled = readOnly || !!field.readOnly;
  const Label = () =>
    hideLabel ? null : (
      <FieldLabel
        label={t(`fields.${field.label}`, { defaultValue: field.label })}
        hint={field.hint ? t(`hints.${doctype ?? "_"}.${field.name}`, { defaultValue: field.hint }) : undefined}
        extra={field.name === "remarks" && field.type === "textarea" ? <PrintedBadge /> : undefined}
      />
    );

  // Currency pickers get their options from the available-currencies endpoint
  // rather than a static list. The fetch is skipped for every other field.
  const needsCurrencyOptions =
    field.type === "select" && field.optionsSource === "currency";
  const currencyOptions = useCurrencies(undefined, needsCurrencyOptions);
  // PDF layout pickers list the published templates (api/pdf_templates.py);
  // empty means "the default layout".
  const needsTemplateOptions = field.type === "select" && field.optionsSource === "pdfTemplate";
  const { data: templateData } = usePdfTemplates(true, needsTemplateOptions);
  const location = useLocation();
  const templates = templateData?.templates ?? [];
  const templateTitle = (id: string) => {
    const tpl = templates.find((entry) => entry.template === id);
    return tpl?.standard ? t("pdfTemplates.standard") : tpl?.title ?? id;
  };

  if (isDisabled) {
    // Link fields render as a clickable link in read-only mode when there's a
    // real destination. Matches the sky-600 treatment in document lists.
    if (field.type === "link" && value) {
      const resolvedLinkDoctype =
        field.linkDoctypeField && rowData
          ? String(rowData[field.linkDoctypeField] ?? "")
              .toLowerCase()
              .replace(/\s+/g, "-")
          : field.linkDoctype;
      const href = linkRefHref(resolvedLinkDoctype, String(value));
      if (href) {
        return (
          <div>
            <Label />
            <p className={hideLabel ? "text-sm" : "py-2 text-sm"}>
              <Link
                to={href}
                state={backStateHere(location)}
                className="text-sky-600 hover:text-sky-800 hover:underline"
              >
                {value}
              </Link>
            </p>
          </div>
        );
      }
    }

    let display = value ?? "-";
    if (needsTemplateOptions) {
      display = value ? templateTitle(String(value)) : t("pdfTemplates.defaultOption", {
        name: templateTitle(templateData?.defaults?.[doctypeLabel(doctype)] ?? "standard") });
    }
    if (field.type === "select" && field.options && value != null && value !== "") {
      const strVal = String(value);
      const match = field.options.find((o) => (typeof o === "string" ? o : o.value) === strVal);
      const lbl = match ? (typeof match === "string" ? match : match.label) : strVal;
      display = t(`fieldOptions.${strVal}`, {
        defaultValue: t(`fieldOptions.${lbl}`, { defaultValue: lbl }),
      });
    }
    if (field.name === "price_source" && typeof value === "string" && value) {
      display = t(`fieldOptions.${value}`, { defaultValue: value });
    }
    if ((field.type === "currency") && typeof value === "number") {
      display = formatCurrency(value, currency);
    }
    if (field.type === "date" && typeof value === "string" && value) {
      display = formatDate(value);
    }
    if (field.type === "datetime" && typeof value === "string" && value) {
      display = value.slice(0, 16); // "YYYY-MM-DD HH:MM" (drop seconds)
    }
    // Multi-line fields (Notes / Terms) keep their line breaks when shown
    // read-only, instead of collapsing to one paragraph like a <p> does.
    const pClass = [
      hideLabel ? "text-sm text-fg" : "py-2 text-sm text-fg",
      field.type === "textarea" ? "whitespace-pre-line" : "",
    ].join(" ").trim();
    return (
      <div>
        <Label />
        <p className={pClass}>{display}</p>
      </div>
    );
  }

  if (field.type === "link") {
    const resolvedField = field.linkDoctypeField && rowData
      ? { ...field, linkDoctype: rowData[field.linkDoctypeField]?.toLowerCase().replace(/\s+/g, "-") }
      : field;
    return (
      <div>
        <Label />
        <LinkField
          field={resolvedField}
          value={value ?? ""}
          onChange={onChange}
          disabled={isDisabled}
          hideLabel
        />
      </div>
    );
  }

  if (needsTemplateOptions) {
    const ownType = pdfTemplateDoctype(doctype)?.doctype ?? doctypeLabel(doctype);
    const defaultId = templateData?.defaults?.[ownType] ?? "standard";
    const options = [
      { value: "", label: t("pdfTemplates.defaultOption", { name: templateTitle(defaultId) }) },
      ...templates
        // Only this document type's layouts; the built-in one exists for every type.
        .filter((tpl) => tpl.standard || tpl.doctype === ownType)
        .filter((tpl) => tpl.published && (!tpl.archived || tpl.template === value))
        .map((tpl) => ({ value: tpl.template, label: tpl.standard ? t("pdfTemplates.standard") : tpl.title })),
    ];
    return (
      <div>
        <Label />
        <Select options={options} value={value ?? ""} placeholder={false}
          onChange={(e) => onChange(e.target.value || null)} />
      </div>
    );
  }

  if (field.type === "select" && (field.options || needsCurrencyOptions)) {
    // Keep the doc's own currency selectable even if it's not in the fetched
    // list (e.g. an older currency no longer on any rate/default).
    const options = needsCurrencyOptions
      ? value && !currencyOptions.includes(value)
        ? [value, ...currencyOptions]
        : currencyOptions
      : // Translate the visible label but keep the stored value (e.g. status
        // "Available" -> "Verfügbar", or "0"/"No" -> "Nein"): try value first,
        // then label, falling back to the raw label.
        field.options!.map((o) => {
          const val = typeof o === "string" ? o : o.value;
          const lbl = typeof o === "string" ? o : o.label;
          return {
            value: val,
            label: t(`fieldOptions.${val}`, {
              defaultValue: t(`fieldOptions.${lbl}`, { defaultValue: lbl }),
            }),
          };
        });
    return (
      <div>
        <Label />
        <Select
          options={options}
          value={value ?? ""}
          onChange={(e) => onChange(e.target.value)}
        />
      </div>
    );
  }

  if (field.type === "textarea") {
    // The printed texts (`remarks`, an offer's `intro_text`) are rendered from a
    // light markup on the PDF, so they get the formatting-help icon. Parent
    // textareas (not child-table cells) are roomier since they sit on their own
    // full-width row.
    const showMarkupHelp = field.name === "remarks" || field.name === "intro_text";
    return (
      <div>
        {!hideLabel && (
          <FieldLabel
            label={t(`fields.${field.label}`, { defaultValue: field.label })}
            hint={field.hint ? t(`hints.${doctype ?? "_"}.${field.name}`, { defaultValue: field.hint }) : undefined}
            extra={showMarkupHelp ? <><NotesMarkupHelp /><PrintedBadge /></> : undefined}
          />
        )}
        <textarea
          className="block w-full rounded-lg bg-surface px-3 py-2 text-sm text-fg ring-1 ring-line transition-all placeholder:text-fg-muted/70 focus:outline-none focus:ring-2 focus:ring-brand/30"
          rows={hideLabel ? 2 : 7}
          value={value ?? ""}
          onChange={(e) => onChange(e.target.value)}
        />
      </div>
    );
  }

  if (field.suggest && rowData) {
    const warehouse =
      (field.suggestWarehouse ?? ["warehouse"]).map((name) => rowData[name]).find(Boolean) ??
      parentData?.warehouse;
    return (
      <div>
        <Label />
        <StockSuggestInput
          kind={field.suggest}
          value={value ?? ""}
          onChange={onChange}
          itemCode={rowData.item_code}
          warehouse={warehouse}
          batchNo={rowData.batch_no}
        />
      </div>
    );
  }

  const inputType =
    field.type === "number" || field.type === "currency"
      ? "number"
      : field.type === "date"
        ? "date"
        : field.type === "datetime"
          ? "datetime-local"
          : "text";

  // <input type="datetime-local"> wants "YYYY-MM-DDTHH:MM"; we store/normalise
  // as "YYYY-MM-DD HH:MM:SS". Convert on the way in (here) and out (onChange).
  const inputValue =
    field.type === "datetime" && typeof value === "string" && value
      ? value.replace(" ", "T").slice(0, 16)
      : (value ?? "");

  return (
    <div>
      <Label />
      <Input
        type={inputType}
        step={field.type === "currency" ? "0.01" : undefined}
        value={inputValue}
        onChange={(e) => {
          const v = e.target.value;
          onChange(
            inputType === "number"
              ? (v === "" && field.default === null ? null : parseFloat(v) || 0)
              : field.type === "datetime"
                ? v.replace("T", " ") // -> "YYYY-MM-DD HH:MM"; backend adds seconds
                : v,
          );
        }}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// ChildTableEditor
// ---------------------------------------------------------------------------

/** Sensible minimum column widths so wide child tables scroll horizontally
 *  instead of crushing inputs down to two characters. */
function childCellWidthClass(field: FieldDef, readOnly: boolean): string {
  if (field.minWidth) return field.minWidth;
  if (field.type === "link") {
    if (["account", "account_head", "income_account", "expense_account"].includes(field.name)) {
      return "min-w-[12rem]";
    }
    if (field.name === "item_code") return "min-w-[10rem]";
    return "min-w-[9rem]";
  }
  if (field.type === "textarea" || field.name === "item_name" || field.name === "description") {
    return "min-w-[12rem]";
  }
  if (field.name === "uom" || field.name === "order_uom") return "min-w-[5.5rem]";
  if (field.type === "currency") return "min-w-[6.75rem] whitespace-nowrap";
  if (field.type === "number") {
    return readOnly || field.readOnly ? "min-w-[4.75rem] whitespace-nowrap" : "min-w-[6.5rem]";
  }
  if (field.type === "date") return "min-w-[9.5rem]";
  if (field.type === "datetime") return "min-w-[11rem]";
  if (field.type === "select") return "min-w-[9rem]";
  if (field.name === "price_source") return "min-w-[7.5rem] whitespace-nowrap";
  return "min-w-[8.5rem]";
}

function ChildTableEditor({
  tableDef,
  rows,
  onChange,
  readOnly,
  currency = "USD",
  parentData,
}: {
  tableDef: ChildTableDef;
  rows: any[];
  onChange: (rows: any[]) => void;
  readOnly: boolean;
  currency?: string;
  parentData?: Record<string, any>;
}) {
  const { t } = useTranslation();
  const updateRow = (idx: number, fieldName: string, value: any) => {
    const updated = rows.map((row, i) =>
      i === idx ? { ...row, [fieldName]: value } : row,
    );
    onChange(updated);
  };

  const addRow = () => {
    const blank: any = {};
    tableDef.fields.forEach((f) => {
      blank[f.name] = f.default !== undefined ? f.default : (f.type === "number" || f.type === "currency" ? 0 : "");
    });
    onChange([...rows, blank]);
  };

  const removeRow = (idx: number) => {
    onChange(rows.filter((_, i) => i !== idx));
  };

  // Line deductions (tableDef.lineDeductions): the Rate column shows and edits
  // the full price (price_list_rate) and the line's rate is that minus the
  // deduction per unit, as the backend computes it. A null label means none.
  const deductions = !!tableDef.lineDeductions;
  const hasDeduction = (row: any) => deductions && row.discount_label != null;
  const fullPrice = (row: any) => flt(row.price_list_rate) || flt(row.rate);
  const patchRow = (idx: number, patch: Record<string, any>) =>
    onChange(rows.map((row, i) => (i === idx ? { ...row, ...patch } : row)));
  const addDeduction = (idx: number) => {
    const row = rows[idx];
    patchRow(idx, { price_list_rate: fullPrice(row), discount_amount: 0, discount_percentage: 0,
      discount_label: t("deductions.defaultLabel") });
  };
  const removeDeduction = (idx: number) => {
    const row = rows[idx];
    patchRow(idx, { rate: fullPrice(row), discount_amount: 0, discount_percentage: 0, discount_label: null });
  };
  const setFullPrice = (idx: number, value: any) => {
    const row = rows[idx];
    patchRow(idx, { price_list_rate: value, rate: flt(value) - flt(row.discount_amount) });
  };
  const setDeduction = (idx: number, value: any) => {
    const row = rows[idx];
    patchRow(idx, { discount_amount: value, discount_percentage: 0, rate: fullPrice(row) - flt(value) });
  };
  // A deduction in percent of the full price; 100 % is free of charge. The
  // backend recalculates the same on save (taxes_and_totals).
  const isPercent = (row: any) => flt(row.discount_percentage) > 0;
  const setPercent = (idx: number, value: any) => {
    const row = rows[idx];
    const pct = Math.min(100, Math.max(0, flt(value)));
    const off = Math.round(fullPrice(row) * pct) / 100;
    patchRow(idx, { discount_percentage: pct, discount_amount: off, rate: pct >= 100 ? 0 : fullPrice(row) - off });
  };
  const setDeductionMode = (idx: number, percent: boolean) => {
    if (percent) setPercent(idx, 10);
    else setDeduction(idx, 0);
  };
  // Standard reasons; the printed text is the reason, optionally "– details".
  const REASONS = ["discount", "free", "goodwill", "trial", "other"] as const;
  const reasonText = (key: string) => t(`deductions.reasons.${key}`);
  const reasonOf = (label: string | null | undefined) =>
    REASONS.find((key) => key !== "other" && String(label ?? "").split(" – ")[0].trim() === reasonText(key)) ?? "other";
  const setReason = (idx: number, key: string) => {
    const row = rows[idx];
    const rest = String(row.discount_label ?? "").split(" – ").slice(reasonOf(row.discount_label) === "other" ? 0 : 1).join(" – ").trim();
    const label = key === "other" ? (rest || t("deductions.defaultLabel")) : rest ? `${reasonText(key)} – ${rest}` : reasonText(key);
    const full = fullPrice(row);
    patchRow(idx, key === "free"
      ? { discount_label: label, discount_percentage: 100, discount_amount: full, rate: 0 }
      : { discount_label: label });
  };
  const rateIndex = tableDef.fields.findIndex((f) => f.name === "rate");
  const rowPadY = readOnly ? "py-2" : "py-1.5";

  return (
    <Card title={t(`tables.${tableDef.key}`, { defaultValue: tableDef.label })}>
      {/* Bottom padding keeps the horizontal scrollbar clear of the last row. */}
      <div className="-mx-6 overflow-x-auto px-6 pb-4">
        <table className="min-w-full divide-y divide-line border-b border-line text-sm">
          <thead>
            <tr>
              <th className="px-2 py-2 text-left text-xs font-medium uppercase tracking-wide text-fg-muted">
                #
              </th>
              {tableDef.fields.map((f) => (
                <th
                  key={f.name}
                  className={`px-2 py-2 text-left text-xs font-medium uppercase tracking-wide text-fg-muted whitespace-nowrap ${childCellWidthClass(f, readOnly)}`}
                >
                  {t(`fields.${f.label}`, { defaultValue: f.label })}
                </th>
              ))}
              {!readOnly && (
                <th className="px-2 py-2 text-left text-xs font-medium uppercase tracking-wide text-fg-muted" />
              )}
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {rows.map((row, idx) => [
              <tr key={idx} className={hasDeduction(row) ? "[&>td]:pb-0" : undefined}>
                <td className={`px-2 ${rowPadY} align-top text-fg-muted`}>{idx + 1}</td>
                {tableDef.fields.map((f) => {
                  const asFullPrice = f.name === "rate" && hasDeduction(row);
                  return (
                    <td key={f.name} className={`px-2 ${rowPadY} align-top ${childCellWidthClass(f, readOnly)}`}>
                      <FieldRenderer
                        field={f}
                        value={asFullPrice ? fullPrice(row) : f.name === "amount" && hasDeduction(row)
                          ? flt(row.qty) * fullPrice(row) : row[f.name]}
                        onChange={(v) => (asFullPrice ? setFullPrice(idx, v) : updateRow(idx, f.name, v))}
                        readOnly={readOnly}
                        rowData={row}
                        hideLabel
                        currency={currency}
                        parentData={parentData}
                      />
                    </td>
                  );
                })}
                {!readOnly && (
                  <td className={`px-2 ${rowPadY} align-top`}>
                    <div className="flex flex-col items-start">
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => removeRow(idx)}
                      >
                        {t("common.remove", { defaultValue: "Remove" })}
                      </Button>
                      {deductions && rateIndex >= 0 && !hasDeduction(row) && (
                        <Button variant="ghost" size="sm" onClick={() => addDeduction(idx)}>
                          {t("deductions.add")}
                        </Button>
                      )}
                    </div>
                  </td>
                )}
              </tr>,
              hasDeduction(row) && rateIndex >= 0 && (
                <tr key={`${idx}-deduction`} className="!border-t-0">
                  <td />
                  <td colSpan={rateIndex} className="px-2 pb-2 align-top">
                    {readOnly ? (
                      <span className="italic text-fg-muted">{row.discount_label}</span>
                    ) : (
                      <div className="flex gap-2">
                        <select
                          className="rounded-lg bg-surface px-2 py-1.5 text-sm ring-1 ring-line"
                          aria-label={t("deductions.reason")}
                          value={reasonOf(row.discount_label)}
                          onChange={(e) => setReason(idx, e.target.value)}
                        >
                          {REASONS.map((key) => <option key={key} value={key}>{reasonText(key)}</option>)}
                        </select>
                        <Input
                          value={row.discount_label ?? ""}
                          onChange={(e) => updateRow(idx, "discount_label", e.target.value)}
                          placeholder={t("deductions.labelPlaceholder")}
                          aria-label={t("deductions.label")}
                          className="italic"
                        />
                      </div>
                    )}
                  </td>
                  <td className="px-2 pb-2 align-top">
                    {!readOnly && (
                      <select
                        className="mb-1 w-full rounded-lg bg-surface px-2 py-1 text-xs ring-1 ring-line"
                        aria-label={t("deductions.mode")}
                        value={isPercent(row) ? "percent" : "amount"}
                        onChange={(e) => setDeductionMode(idx, e.target.value === "percent")}
                      >
                        <option value="amount">{t("deductions.modeAmount", { currency: currency || "CHF" })}</option>
                        <option value="percent">{t("deductions.modePercent")}</option>
                      </select>
                    )}
                    {isPercent(row) ? (
                      <FieldRenderer
                        field={{ name: "discount_percentage", label: "Discount %", type: "number" }}
                        value={row.discount_percentage}
                        onChange={(v) => setPercent(idx, v)}
                        readOnly={readOnly}
                        rowData={row}
                        hideLabel
                      />
                    ) : (
                      <FieldRenderer
                        field={{ name: "discount_amount", label: "Deduction", type: "currency" }}
                        value={row.discount_amount}
                        onChange={(v) => setDeduction(idx, v)}
                        readOnly={readOnly}
                        rowData={row}
                        hideLabel
                        currency={currency}
                      />
                    )}
                  </td>
                  <td className="whitespace-nowrap px-2 pb-2 pt-3 text-right align-top italic text-fg-muted">
                    −{formatCurrency(flt(row.qty) * flt(row.discount_amount), currency)}
                  </td>
                  <td colSpan={Math.max(tableDef.fields.length - rateIndex - 2, 0) || undefined}
                    className="px-2 pb-2 align-top text-xs text-fg-muted">
                    {t("deductions.perUnit")}
                  </td>
                  {!readOnly && (
                    <td className="px-2 pb-2 align-top">
                      <Button variant="ghost" size="sm" onClick={() => removeDeduction(idx)}>
                        {t("deductions.remove")}
                      </Button>
                    </td>
                  )}
                </tr>
              ),
            ])}
          </tbody>
        </table>
      </div>
      {!readOnly && (
        <div className="mt-2">
          <Button variant="secondary" size="sm" onClick={addRow}>
            {t("common.addRow")}
          </Button>
        </div>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// DocumentActions
// ---------------------------------------------------------------------------

function DocumentActions({
  isNew,
  doctype,
  name,
  docstatus,
  discarded,
  saving,
  dirty,
  config,
  doc,
  onSave,
  onSubmit,
  onCancel,
  onConvert,
  onDiscard,
  onSoftCancel,
  onRefresh,
  softCancelDone,
  draftReadOnly,
}: {
  isNew: boolean;
  doctype?: string;
  name?: string;
  docstatus: number;
  discarded?: boolean;
  saving: boolean;
  /** Edits not saved yet; drives the Save / Saved state. */
  dirty: boolean;
  config: ReturnType<typeof getDoctypeConfig>;
  doc: Record<string, any>;
  onSave: () => void;
  onSubmit: () => void;
  onCancel: () => void;
  onConvert: (targetDoctype: string) => void;
  onDiscard: () => void;
  onSoftCancel: () => void;
  onRefresh: () => void;
  softCancelDone?: boolean;
  /** Hide draft mutation actions for externally sourced immutable records. */
  draftReadOnly?: boolean;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  // Two-step cancel: clicking "Cancel" doesn't cancel — it arms confirmation.
  // The confirm button then renders in a DIFFERENT place (pushed right) while
  // the original spot becomes a safe "Don't cancel", so a double-click can't
  // accidentally go through with this irreversible action.
  const [confirmingCancel, setConfirmingCancel] = useState(false);
  // Discard (drafts only) is a soft delete — reversible at the DB level — so a
  // lighter inline two-step arm is enough.
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  const [confirmingSoftCancel, setConfirmingSoftCancel] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  if (!config) return null;

  const showCancel = !isNew && config.canCancel && docstatus === 1;
  const visibleConversions = config.conversions.filter((conv) => !conv.when || conv.when(doc));
  const visibleHeaderActions = !isNew && name && !confirmingCancel
    ? (config.headerActions ?? []).filter((action) =>
        action.when ? action.when(doc) : docstatus === 1 && !discarded,
      )
    : [];

  return (
    <div className="flex flex-wrap items-center gap-2">
      {!isNew && doctype && name && <PdfButton doctype={doctype} name={name} />}
      {docstatus < 1 && !discarded && !draftReadOnly && (
        <SaveButton dirty={dirty} saving={saving} isNew={isNew} onClick={onSave} />
      )}
      {!isNew && config.canSubmit && docstatus === 0 && !discarded && (
        <Button variant="secondary" onClick={onSubmit}>
          {t("common.submit")}
        </Button>
      )}
      {/* Discard draft (soft delete) — only on an unsubmitted, saved draft. */}
      {!isNew && config.canSubmit && docstatus === 0 && !discarded && (
        confirmingDiscard ? (
          <>
            <Button variant="secondary" onClick={() => setConfirmingDiscard(false)}>
              {t("common.keepDraft")}
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                setConfirmingDiscard(false);
                onDiscard();
              }}
            >
              {t("common.discardDraftConfirm")}
            </Button>
          </>
        ) : (
          <Button variant="ghost" onClick={() => setConfirmingDiscard(true)}>
            {t("common.discardDraft")}
          </Button>
        )
      )}
      {/* Soft-cancel (e.g. a Reservation -> "Cancelled"): a plain field update,
          NOT a document cancel — the ERP has no hard delete. Reversible (the
          status can be set back), so a light inline two-step is enough. */}
      {config.softCancel && !isNew && !discarded && !softCancelDone && (
        confirmingSoftCancel ? (
          <>
            <Button variant="secondary" onClick={() => setConfirmingSoftCancel(false)}>
              {t("common.keepBooking")}
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                setConfirmingSoftCancel(false);
                onSoftCancel();
              }}
            >
              {t("common.cancelBookingConfirm")}
            </Button>
          </>
        ) : (
          <Button variant="ghost" onClick={() => setConfirmingSoftCancel(true)}>
            {t("common.cancelBooking")}
          </Button>
        )
      )}
      {/* Original Cancel button position. In confirm mode it becomes the safe
          "Don't cancel" so a stray repeat click here aborts rather than fires. */}
      {showCancel && (
        confirmingCancel ? (
          <Button variant="secondary" onClick={() => setConfirmingCancel(false)}>
            {t("common.cancelDocAbort")}
          </Button>
        ) : (
          <Button variant="danger" onClick={() => setConfirmingCancel(true)}>
            {t("common.cancelDoc")}
          </Button>
        )
      )}
      {/* Conversions are hidden while confirming to keep the choice unambiguous. */}
      {!isNew &&
        docstatus === 1 &&
        !confirmingCancel &&
        visibleConversions.map((conv) => (
          <Button
            key={conv.targetDoctype}
            variant="secondary"
            onClick={() => onConvert(conv.targetDoctype)}
          >
            {t(`conversions.${conv.label}`, { defaultValue: conv.label })}
          </Button>
        ))}
      {/* Plugin-registered header actions (e.g. "Reserve and pack"). */}
      {visibleHeaderActions.map((action) => (
        <Button
          key={action.id}
          variant={action.variant ?? "primary"}
          disabled={busyAction === action.id}
          onClick={async () => {
            if (action.to) {
              const target = typeof action.to === "function" ? action.to(doc, name!) : action.to;
              navigate(target, { state: backStateHere(location) });
              return;
            }
            if (action.onClick) {
              setBusyAction(action.id);
              try {
                await action.onClick({
                  doctype: doctype!,
                  name: name!,
                  doc,
                  navigate,
                  refresh: onRefresh,
                });
              } finally {
                setBusyAction(null);
              }
            }
          }}
        >
          {t(action.label, { defaultValue: action.label })}
        </Button>
      ))}
      {/* The actual confirm — deliberately placed far from the original button
          (pushed to the opposite end) so it can't be hit by a double-click. */}
      {showCancel && confirmingCancel && (
        <Button
          variant="danger"
          className="ml-auto"
          onClick={() => {
            setConfirmingCancel(false);
            onCancel();
          }}
        >
          {t("common.cancelDocConfirmBtn")}
        </Button>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Recalculation helper
// ---------------------------------------------------------------------------

function recalculate(formData: any, config: ReturnType<typeof getDoctypeConfig>) {
  if (!config) return formData;

  const updated = { ...formData };

  // Recalculate item amounts
  const hasItems = config.childTables.some((ct) => ct.key === "items");
  if (hasItems && config.childTables.find((ct) => ct.key === "items")?.fields.some((f) => f.name === "rate") && Array.isArray(updated.items)) {
    updated.items = updated.items.map((item: any) => ({
      ...item,
      amount: flt(item.qty, 2) * flt(item.rate, 2),
    }));

    if (config.fields.some((f) => f.name === "net_total")) {
      updated.net_total = updated.items.reduce(
        (sum: number, item: any) => sum + flt(item.amount, 2), 0,
      );
    }
  }

  // Recalculate taxes
  const hasTaxes = config.childTables.some((ct) => ct.key === "taxes");
  if (hasTaxes && Array.isArray(updated.taxes)) {
    updated.taxes = updated.taxes.map((tax: any) => {
      if (tax.charge_type === "On Net Total") {
        return {
          ...tax,
          tax_amount: flt(updated.net_total, 2) * flt(tax.rate, 2) / 100,
        };
      }
      return tax;
    });

    const totalTax = updated.taxes.reduce(
      (sum: number, t: any) => sum + flt(t.tax_amount, 2),
      0,
    );
    updated.total_taxes_and_charges = totalTax;
    updated.grand_total = flt(updated.net_total, 2) + totalTax;
  }

  return updated;
}

// ---------------------------------------------------------------------------
// Main form page
// ---------------------------------------------------------------------------

export default function DocumentFormPage() {
  const { doctype, name } = useParams<{ doctype: string; name: string }>();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { t } = useTranslation();
  const { user: accessUser } = useAuth();
  // Fields the user's access profile hides are neither shown nor sent.
  const config = useMemo(
    () => visibleDoctypeConfig(getDoctypeConfig(doctype ?? ""), accessUser?.restrictions),
    [doctype, accessUser?.restrictions],
  );
  const isNew = !name;
  usePageTitle(isNew ? (config?.label ?? null) : (name ?? config?.label ?? null));

  const [formData, setFormData] = useState<any>({});
  const [deliverableBackorders, setDeliverableBackorders] = useState<DeliverableBackorderLine[]>([]);
  useEffect(() => {
    setDeliverableBackorders([]);
  }, [doctype, name]);
  const deliverableGroups = useMemo(
    () => groupDeliverableBackorders(deliverableBackorders),
    [deliverableBackorders],
  );
  // Only user edits mark the form dirty; loads, saves and programmatic
  // defaults (e.g. currency) leave it clean.
  const { dirty, markDirty, markClean } = useUnsavedChanges();
  // True once the user picks a currency by hand, so auto-defaulting backs off.
  const [currencyTouched, setCurrencyTouched] = useState(false);

  // Fetch existing document
  const { data: existingDoc, isLoading } = useQuery({
    queryKey: ["document", doctype, name],
    queryFn: () => api.getDocument(doctype!, name!),
    enabled: !!doctype && !!name && !isNew,
  });

  // --- Currency defaulting (new documents only) ----------------------------
  // Pre-fill the transaction currency from the selected party's default
  // currency, falling back to the company base — mirroring the backend's
  // precedence — until the user picks one. Only sales/purchase docs have it.
  const hasCurrencyField = useMemo(
    () => !!config?.fields.some((f) => f.name === "currency"),
    [config],
  );
  const partyType = config?.partyField;
  const partyName = partyType ? formData[partyType] : undefined;
  const companyCurrency = useBaseCurrency(formData.company);

  const { data: partyMaster } = useQuery({
    queryKey: ["master", partyType, partyName],
    queryFn: () => api.getMaster(partyType!, partyName!),
    enabled: isNew && hasCurrencyField && !!partyType && !!partyName,
    staleTime: 5 * 60 * 1000,
  });

  useEffect(() => {
    if (!isNew || !hasCurrencyField || currencyTouched) return;
    let suggested: string | undefined;
    if (partyName) {
      if (!partyMaster) return; // wait for the party's currency before defaulting
      suggested = partyMaster.default_currency || companyCurrency;
    } else {
      suggested = companyCurrency;
    }
    if (suggested && suggested !== formData.currency) {
      setFormData((prev: any) => ({ ...prev, currency: suggested }));
    }
  }, [
    isNew, hasCurrencyField, currencyTouched,
    partyName, partyMaster, companyCurrency, formData.currency,
  ]);

  // Initialize formData
  useEffect(() => {
    if (isNew && config) {
      const defaults: any = {};
      config.fields.forEach((f) => {
        if (f.type === "date" && f.name !== "valid_from" && f.name !== "valid_upto" && f.name !== "bill_date" && f.name !== "schedule_date") {
          defaults[f.name] = formatLocalDate();
        } else {
          defaults[f.name] = f.default ?? "";
        }
      });
      config.childTables.forEach((ct) => {
        defaults[ct.key] = [];
      });
      defaults.docstatus = 0;
      setFormData(defaults);
      markClean();
    } else if (existingDoc) {
      setFormData(existingDoc);
      markClean();
    }
  }, [isNew, existingDoc, config, markClean]);

  // A new offer starts with the default intro and closing texts (Settings →
  // PDF Templates); the server applies the same defaults to API-created offers.
  const textType = PDF_TEMPLATE_DOCTYPES.find((entry) => entry.slug === config?.slug && entry.texts);
  const textDefaults = usePdfTextDefaults(isNew && !!textType, textType?.doctype);
  const prefilledTexts = useRef(false);
  useEffect(() => {
    if (!isNew || prefilledTexts.current || !textDefaults.data || formData.docstatus !== 0) return;
    prefilledTexts.current = true;
    const { intro_text, remarks } = textDefaults.data;
    setFormData((prev: any) => ({
      ...prev,
      intro_text: prev.intro_text || intro_text,
      remarks: prev.remarks || remarks,
    }));
  }, [isNew, textDefaults.data, formData.docstatus]);

  // Mutations
  const createMut = useMutation({
    mutationFn: (data: any) => api.createDocument(doctype!, data),
    onSuccess: (result) => {
      markClean();
      queryClient.invalidateQueries({ queryKey: ["documents", doctype] });
      if (doctype === "reservation" || doctype === "asset") {
        queryClient.invalidateQueries({ queryKey: ["fleet-calendar"] });
        queryClient.invalidateQueries({ queryKey: ["availability"] });
      }
      navigate(`/app/${doctype}/${result.name}`, { replace: true });
    },
  });

  const updateMut = useMutation({
    mutationFn: (data: any) => api.updateDocument(doctype!, name!, data),
    onSuccess: (result) => {
      queryClient.invalidateQueries({ queryKey: ["document", doctype, name] });
      queryClient.invalidateQueries({ queryKey: ["documents", doctype] });
      if (doctype === "reservation" || doctype === "asset") {
        queryClient.invalidateQueries({ queryKey: ["fleet-calendar"] });
        queryClient.invalidateQueries({ queryKey: ["availability"] });
      }
      setFormData(result);
      markClean();
    },
  });

  const submitMut = useMutation({
    mutationFn: () => api.submitDocument(doctype!, name!),
    onSuccess: (result) => {
      setFormData(result);
      setDeliverableBackorders(
        Array.isArray(result?._deliverable_backorders) ? result._deliverable_backorders : [],
      );
      markClean();
      queryClient.invalidateQueries({ queryKey: ["document", doctype, name] });
      queryClient.invalidateQueries({ queryKey: ["documents", doctype] });
      if (doctype && STOCK_MOVING_DOCTYPES.has(doctype)) {
        queryClient.invalidateQueries({ queryKey: ["report", "sales-backlog"] });
        queryClient.invalidateQueries({ queryKey: ["report", "stock-detail"] });
      }
      if (doctype === "reservation" || doctype === "asset") {
        queryClient.invalidateQueries({ queryKey: ["fleet-calendar"] });
        queryClient.invalidateQueries({ queryKey: ["availability"] });
      }
    },
  });

  const cancelMut = useMutation({
    mutationFn: () => api.cancelDocument(doctype!, name!),
    onSuccess: (result) => {
      setFormData(result);
      setDeliverableBackorders([]);
      markClean();
      queryClient.invalidateQueries({ queryKey: ["document", doctype, name] });
      queryClient.invalidateQueries({ queryKey: ["documents", doctype] });
      if (doctype && STOCK_MOVING_DOCTYPES.has(doctype)) {
        queryClient.invalidateQueries({ queryKey: ["report", "sales-backlog"] });
        queryClient.invalidateQueries({ queryKey: ["report", "stock-detail"] });
      }
      if (doctype === "reservation" || doctype === "asset") {
        queryClient.invalidateQueries({ queryKey: ["fleet-calendar"] });
        queryClient.invalidateQueries({ queryKey: ["availability"] });
      }
    },
  });

  const discardMut = useMutation({
    mutationFn: () => api.discardDocument(doctype!, name!),
    onSuccess: () => {
      // The draft is now hidden from the default list; leave the editor.
      markClean();
      queryClient.invalidateQueries({ queryKey: ["documents", doctype] });
      if (doctype === "reservation" || doctype === "asset") {
        queryClient.invalidateQueries({ queryKey: ["fleet-calendar"] });
        queryClient.invalidateQueries({ queryKey: ["availability"] });
      }
      navigate(`/app/${doctype}`, { replace: true });
    },
  });

  const convertMut = useMutation({
    mutationFn: (targetDoctype: string) =>
      api.convertDocument(doctype!, name!, targetDoctype),
    onSuccess: (result, targetDoctype) => {
      const targetSlug = targetDoctype.toLowerCase().replace(/\s+/g, "-");
      navigate(`/app/${targetSlug}/${result.name}`);
    },
  });

  // Field change handler with recalculation
  const setField = useCallback(
    (fieldName: string, value: any) => {
      if (fieldName === "currency") setCurrencyTouched(true);
      markDirty();
      setFormData((prev: any) => {
        const next = { ...prev, [fieldName]: value };
        // A new currency invalidates any prior rate; clear it so the backend
        // re-resolves the exchange rate for the chosen currency.
        if (fieldName === "currency" && config?.usesExchangeRate !== false) next.conversion_rate = 0;
        if (doctype === "reservation" && fieldName === "asset" && value) next.allocation_mode = "Unit";
        // Changing the customer on a draft clears any addresses from the prior
        // customer so the new customer's defaults or picked addresses take over.
        if (fieldName === "customer" && value !== prev.customer && config && (prev.docstatus ?? 0) === 0) {
          Object.assign(next, clearDocumentAddresses(config.fields));
        }
        return recalculate(next, config);
      });
    },
    [config, doctype, markDirty],
  );

  const patchFields = useCallback(
    (patch: Record<string, any>) => {
      markDirty();
      setFormData((prev: any) => recalculate({ ...prev, ...patch }, config));
    },
    [config, markDirty],
  );

  const setChildTable = useCallback(
    (key: string, rows: any[]) => {
      markDirty();
      setFormData((prev: any) => {
        const next = { ...prev, [key]: rows };
        return recalculate(next, config);
      });
    },
    [config, markDirty],
  );

  const handleSave = () => {
    if (isNew) {
      createMut.mutate(formData);
    } else {
      updateMut.mutate(formData);
    }
  };

  const handleSubmit = () => {
    submitMut.mutate();
  };

  const handleCancel = () => {
    // Cancelling reverses all postings (GL + stock) and is irreversible. The
    // two-step confirm UI lives in DocumentActions (the confirm button appears
    // in a different place, so a double-click can't fire it by accident).
    cancelMut.mutate();
  };

  const handleConvert = (targetDoctype: string) => {
    convertMut.mutate(targetDoctype);
  };

  const handleDiscard = () => {
    // Soft delete of an unwanted draft — no postings to reverse. Confirmation
    // is handled inline in DocumentActions.
    discardMut.mutate();
  };

  const handleSoftCancel = () => {
    // Flip a field to a terminal value (e.g. a Reservation's status ->
    // "Cancelled", which frees the calendar) via an ordinary update — there is
    // no hard delete for documents. Reuses the update mutation + payload.
    if (!config?.softCancel) return;
    updateMut.mutate({ ...formData, [config.softCancel.field]: config.softCancel.value });
  };

  if (!config) {
    return (
      <p className="text-fg-muted">
        Unknown document type: {doctype}
      </p>
    );
  }

  if (!isNew && isLoading) {
    return <p className="text-fg-muted">{t("common.loading")}</p>;
  }

  const docstatus: number = formData.docstatus ?? 0;
  const discarded = !!formData.discarded;
  const importedBankTransaction = doctype === "bank-transaction" && !!formData.bank_statement_import;
  // A discarded draft is voided/terminal — lock it like a submitted document.
  const readOnly = docstatus >= 1 || discarded || importedBankTransaction;

  // The document's currency drives how amounts are formatted (€/£/¥ vs $).
  // Documents without a currency field (Stock Entry, …) store their values in
  // the company BASE currency — falling back to a hardcoded USD stamped $ on
  // CHF numbers. Fall back to the company currency instead.
  const docCurrency: string = formData.currency || companyCurrency;
  const docRate: number = flt(formData.conversion_rate ?? 1);

  // Separate editable parent fields from computed/totals fields. Address pairs
  // (billing / shipping link + printed display) are rendered in one unified
  // <DocumentAddresses /> section below the grid; remaining textareas
  // (Notes / Terms) sit full-width below that.
  const editableFields = config.fields.filter((f) => !f.readOnly);
  const addressKinds = detectAddressKinds(editableFields);
  const excludedAddressFields = addressFieldsForKinds(addressKinds);
  const addressLabels = {
    billing: editableFields.find((f) => f.name === "billing_address")?.label,
    shipping: editableFields.find((f) => f.name === "shipping_address")?.label,
  };
  const gridFields = editableFields.filter(
    (f) => f.type !== "textarea" && !excludedAddressFields.has(f.name),
  );
  const noteFields = editableFields.filter(
    (f) => f.type === "textarea" && !excludedAddressFields.has(f.name),
  );
  const totalsFields = config.fields.filter((f) => f.readOnly);

  return (
    <div className="space-y-6">
      {/* Header — stacks on mobile (status pill on top, action buttons
          below) since on a narrow screen the action buttons wrap to multiple
          lines and items-center vertically centers the pill against the
          tall buttons column, leaving it floating in dead space. From sm:
          up, side-by-side again. */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-3">
          {!isNew && <DocPager slug={config.slug} name={name!} onSave={handleSave} />}
          {!isNew && formData.status && (
            <StatusBadge status={formData.status} />
          )}
          {!isNew && formData.currency && (
            <span
              className="inline-flex items-center gap-1 rounded-full bg-surface-subtle px-2.5 py-0.5 text-xs font-medium text-fg-muted ring-1 ring-line"
              title={docRate !== 1 ? `1 ${docCurrency} = ${docRate} base currency` : undefined}
            >
              {docCurrency}
              {docRate !== 1 && <span className="text-fg-muted/70">@ {docRate}</span>}
            </span>
          )}
          {!isNew && <RecordNotesLink recordType={config.slug} recordId={name} />}
        </div>
        <DocumentActions
          isNew={isNew}
          doctype={doctype}
          name={name}
          docstatus={docstatus}
          saving={createMut.isPending || updateMut.isPending}
          dirty={dirty}
          config={config}
          doc={formData}
          discarded={discarded}
          onSave={handleSave}
          onSubmit={handleSubmit}
          onCancel={handleCancel}
          onConvert={handleConvert}
          onDiscard={handleDiscard}
          onSoftCancel={handleSoftCancel}
          onRefresh={() => {
            queryClient.invalidateQueries({ queryKey: ["document", doctype, name] });
            queryClient.invalidateQueries({ queryKey: ["documents", doctype] });
          }}
          softCancelDone={
            !!config.softCancel &&
            formData[config.softCancel.field] === config.softCancel.value
          }
          draftReadOnly={importedBankTransaction}
        />
      </div>

      {/* Error display */}
      {(createMut.error || updateMut.error || submitMut.error || cancelMut.error) && (
        <div className="rounded-lg bg-rose-50 p-4 text-sm text-rose-700 ring-1 ring-rose-200">
          {(createMut.error ?? updateMut.error ?? submitMut.error ?? cancelMut.error)
            ?.message ?? t("common.errorOccurred")}
        </div>
      )}

      {(formData._validation?.warnings ?? []).map((warning: any) => (
        <div key={warning.code} className="rounded-lg bg-amber-50 p-4 text-sm text-amber-900" role="status">
          {warning.code === "asset_unassigned"
            ? t("rentals.poolWarning")
            : t(`documentWarnings.${warning.code}`, {
                // Every field of the warning can be used in its translation; amounts formatted.
                ...Object.fromEntries(Object.entries(warning).map(([key, value]) =>
                  [key, typeof value === "number" ? formatNumber(value) : value])),
                defaultValue: warning.message,
              })}
        </div>
      ))}

      {deliverableGroups.length > 0 && (
        <div
          role="status"
          className="rounded-lg border border-amber-300/80 bg-amber-50/80 p-4 text-sm text-amber-950"
        >
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-start gap-2.5">
              <PackageCheck size={18} className="mt-0.5 shrink-0 text-amber-700" />
              <div>
                <div className="font-semibold text-amber-950">
                  {t("mentions.receiptBackordersTitle", {
                    count: deliverableGroups.length,
                    defaultValue: "{{count}} open sales order(s) can now be delivered",
                  })}
                </div>
                <p className="mt-0.5 text-xs text-amber-900/80">
                  {t("mentions.receiptBackordersSubtitle", {
                    defaultValue: "Stock received on this document satisfies waiting backorders.",
                  })}
                </p>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Link
                to="/reports/sales-backlog?only_deliverable=true"
                className="inline-flex items-center gap-1 text-xs font-medium text-amber-800 hover:underline"
              >
                {t("mentions.viewAll")}
                <ArrowUpRight size={13} />
              </Link>
              <button
                type="button"
                onClick={() => setDeliverableBackorders([])}
                aria-label={t("mentions.close")}
                className="rounded p-1 text-amber-800 hover:bg-amber-100"
              >
                <X size={15} />
              </button>
            </div>
          </div>
          <div className="mt-3 divide-y divide-amber-200/70 rounded-md border border-amber-200/80 bg-white">
            {deliverableGroups.map((order) => (
              <div
                key={order.sales_order}
                className="flex flex-col gap-2 px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                    <Link
                      to={`/app/sales-order/${order.sales_order}`}
                      className="font-semibold text-gray-900 hover:text-blue-700 hover:underline"
                    >
                      {order.sales_order}
                    </Link>
                    {order.customer_name && (
                      <span className="truncate text-xs text-gray-600">{order.customer_name}</span>
                    )}
                    {order.delivery_date && (
                      <span className="rounded bg-amber-100/80 px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-amber-900">
                        {order.delivery_date}
                      </span>
                    )}
                  </div>
                  <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-gray-600">
                    {order.lines.map((line, idx) => (
                      <span key={`${line.item_code}-${idx}`}>
                        <span className="font-medium text-emerald-700">
                          {formatNumber(line.deliverable_qty)}
                        </span>
                        {line.deliverable_qty < line.open_qty && (
                          <span className="text-gray-400">/{formatNumber(line.open_qty)}</span>
                        )}{" "}
                        × <span className="font-medium text-gray-800">{line.item_code}</span>
                      </span>
                    ))}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      navigate("/chat", {
                        state: { prefillMessage: buildDeliverChatPrompt(order, name) },
                      })
                    }
                    className="inline-flex items-center gap-1 rounded-md bg-amber-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-amber-700"
                  >
                    <MessageSquare size={12} />
                    {t("mentions.deliverInChat")}
                  </button>
                  <Link
                    to={`/app/sales-order/${order.sales_order}`}
                    className="inline-flex items-center rounded-md border border-gray-200 bg-white px-2.5 py-1 text-xs font-medium text-gray-700 hover:bg-gray-50"
                  >
                    {t("mentions.openOrder")}
                  </Link>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Parent fields */}
      <Card>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {gridFields.map((field) => (
            <FieldRenderer
              key={field.name}
              field={field}
              value={formData[field.name]}
              onChange={(v) => setField(field.name, v)}
              readOnly={readOnly}
              rowData={formData}
              currency={docCurrency}
              doctype={doctype}
            />
          ))}
        </div>
        {/* Unified Invoice + Delivery Address section */}
        {addressKinds.length > 0 && (
          <DocumentAddresses
            customer={formData.customer}
            values={{
              billing_address: formData.billing_address,
              billing_address_display: formData.billing_address_display,
              shipping_address: formData.shipping_address,
              shipping_address_display: formData.shipping_address_display,
            }}
            readOnly={readOnly || docstatus !== 0}
            kinds={addressKinds}
            labels={addressLabels}
            onChange={patchFields}
          />
        )}
        {/* Notes / Terms — full width, below Company/Currency etc. */}
        {noteFields.length > 0 && (
          <div className="mt-4 space-y-4">
            {noteFields.map((field) => (
              <FieldRenderer
                key={field.name}
                field={field}
                value={formData[field.name]}
                onChange={(v) => setField(field.name, v)}
                readOnly={readOnly}
                rowData={formData}
                currency={docCurrency}
                doctype={doctype}
              />
            ))}
          </div>
        )}
      </Card>

      {/* Child tables */}
      {config.childTables.map((ct) => (
        <ChildTableEditor
          key={ct.key}
          tableDef={ct}
          rows={formData[ct.key] ?? []}
          onChange={(rows) => setChildTable(ct.key, rows)}
          readOnly={readOnly}
          currency={docCurrency}
          parentData={formData}
        />
      ))}

      {/* Submitted orders: what happened to each line, and closing what is left open. */}
      {!isNew && name && docstatus === 1 && (config.slug === "sales-order" || config.slug === "purchase-order") && (
        <OrderLineProgress slug={config.slug} name={name} lines={formData.items ?? []} />
      )}

      {/* Totals section */}
      {totalsFields.length > 0 && (
        <Card title={t("common.totals")}>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            {totalsFields.map((field) => (
              <FieldRenderer
                key={field.name}
                field={field}
                value={formData[field.name]}
                onChange={() => {}}
                readOnly={true}
                currency={docCurrency}
              />
            ))}
          </div>
        </Card>
      )}

      {!isNew && name && <RecordAttachments recordType={config.slug} recordId={name} />}
      {!isNew && name && <RecordNotes recordType={config.slug} recordId={name} />}
    </div>
  );
}

/** "quotation" -> "Quotation", the key PDF template defaults use. */
function doctypeLabel(slug: string | undefined) {
  return (slug ?? "").split("-").map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join(" ");
}
