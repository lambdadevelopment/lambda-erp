import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendDir = path.resolve(__dirname, "..");
const require = createRequire(import.meta.url);
const esbuild = require(path.join(frontendDir, "node_modules/esbuild"));

// Import pure helpers directly (Node 24 native TypeScript stripping).
const helpers = await import(
  pathToFileURL(path.join(frontendDir, "src/lib/document-addresses.ts")).href
);

const {
  ADDRESS_FIELD_NAMES,
  addressFieldsForKinds,
  clearDocumentAddresses,
  detectAddressKinds,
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
} = helpers;

// Bundle the React component once into a temp ESM module so we can SSR-render
// the actual TSX component with React, React Router, React Query, and i18next.
const tmpDir = fs.mkdtempSync(path.join(frontendDir, ".test-bundle-"));
const cleanupTmp = () => fs.rmSync(tmpDir, { recursive: true, force: true });
process.on("exit", cleanupTmp);

const mockAuthPath = path.join(tmpDir, "mock-auth.tsx");
fs.writeFileSync(
  mockAuthPath,
  `
import React, { createContext, useContext } from "react";
export const TestAuthContext = createContext({ user: null });
export function useAuth() {
  return useContext(TestAuthContext);
}
`,
);

const bundleOut = path.join(tmpDir, "harness.mjs");
const harnessEntry = path.join(tmpDir, "entry.tsx");
fs.writeFileSync(
  harnessEntry,
  `
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nextProvider } from "react-i18next";
import i18next from "i18next";
import en from "${path.join(frontendDir, "src/i18n/locales/en.json")}";
import de from "${path.join(frontendDir, "src/i18n/locales/de.json")}";
import fr from "${path.join(frontendDir, "src/i18n/locales/fr.json")}";
import { DocumentAddresses } from "@/components/document-addresses";
import { getDoctypeConfig } from "@/lib/doctypes";
import { TestAuthContext } from "${mockAuthPath}";

export { getDoctypeConfig, DocumentAddresses };

export function renderAddresses(props: any, opts?: { lang?: string; restrictions?: any }) {
  const i18n = i18next.createInstance();
  i18n.init({
    lng: opts?.lang ?? "en",
    resources: {
      en: { translation: en },
      de: { translation: de },
      fr: { translation: fr },
    },
    interpolation: { escapeValue: false },
  });
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const user = opts?.restrictions ? { restrictions: opts.restrictions } : null;
  return renderToStaticMarkup(
    React.createElement(
      TestAuthContext.Provider,
      { value: { user } },
      React.createElement(
        I18nextProvider,
        { i18n },
        React.createElement(
          QueryClientProvider,
          { client: qc },
          React.createElement(
            MemoryRouter,
            { initialEntries: ["/app/sales-order/SO-00001"] },
            React.createElement(DocumentAddresses, props),
          ),
        ),
      ),
    ),
  );
}
`,
);

await esbuild.build({
  entryPoints: [harnessEntry],
  bundle: true,
  format: "esm",
  platform: "node",
  outfile: bundleOut,
  define: { "import.meta.env": "{}" },
  alias: {
    "@/contexts/auth-context": mockAuthPath,
    "@": path.join(frontendDir, "src"),
  },
  jsx: "automatic",
  packages: "external",
});

const { renderAddresses, getDoctypeConfig } = await import(
  pathToFileURL(bundleOut).href
);

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const SAVED_INVOICE = {
  address: "ADDR-INV-01",
  label: "Accounting",
  title: "Test Hospital, Accounting, Zurich",
  text: "Test Hospital\nAccounting\nPO Box 12\n8001 Zurich",
  for_invoices: true,
  for_deliveries: false,
  default_invoice: true,
  default_delivery: false,
  disabled: false,
  instructions: null,
};

const SAVED_DELIVERY = {
  address: "TEST-SPITAL-STOP04",
  label: "Radiology Stop 04",
  title: "Test Hospital, Radiology Stop 04, Zurich",
  text: "Test Hospital\nRadiology, Building B\nSTOP 04\nMain Street 1\n8001 Zurich",
  for_invoices: false,
  for_deliveries: true,
  default_invoice: false,
  default_delivery: true,
  disabled: false,
  instructions: "Deliver via loading dock B before 11:00",
};

const SAVED_DISABLED = {
  address: "ADDR-OLD-99",
  label: "Old Warehouse",
  text: "Test Hospital\nOld Street 99\n8001 Zurich",
  for_invoices: true,
  for_deliveries: true,
  default_invoice: false,
  default_delivery: false,
  disabled: true,
  instructions: null,
};

const USED_ONE_OFF = {
  text: "Test Hospital\nCardiology Ward 3\nMain Street 1\n8001 Zurich",
  times: 3,
  last_used: "2026-11-20",
  last_document: { doctype: "Sales Order", name: "SO-00042" },
};

const SAMPLE_BOOK = {
  customer: "CUST-001",
  customer_name: "Test Hospital",
  saved: [SAVED_INVOICE, SAVED_DELIVERY, SAVED_DISABLED],
  used_delivery_addresses: [USED_ONE_OFF],
  used_invoice_addresses: [],
};

// ---------------------------------------------------------------------------
// 1. Pure state transitions & compatibility with lambda_erp/addresses.py
// ---------------------------------------------------------------------------

test("ADDRESS_FIELD_NAMES contains the exact 4 DB columns", () => {
  assert.deepEqual(
    [...ADDRESS_FIELD_NAMES].sort(),
    [
      "billing_address",
      "billing_address_display",
      "shipping_address",
      "shipping_address_display",
    ],
  );
});

test("detectAddressKinds covers all 4 sales doctypes and plugin doctypes", () => {
  for (const slug of ["quotation", "sales-order", "delivery-note", "sales-invoice"]) {
    const cfg = getDoctypeConfig(slug);
    assert.ok(cfg, `Expected config for ${slug}`);
    assert.deepEqual(detectAddressKinds(cfg.fields), ["billing", "shipping"]);
    assert.equal(addressFieldsForKinds(detectAddressKinds(cfg.fields)).size, 4);
  }
  // Non-sales doctypes do not get address cards.
  assert.deepEqual(detectAddressKinds(getDoctypeConfig("purchase-order").fields), []);
  assert.deepEqual(detectAddressKinds(getDoctypeConfig("journal-entry").fields), []);
  // Plugin doctype with only shipping pair gets only shipping.
  assert.deepEqual(
    detectAddressKinds([
      { name: "customer" },
      { name: "shipping_address" },
      { name: "shipping_address_display" },
    ]),
    ["shipping"],
  );
});

test("picking a saved address sets link and live display preview immediately", () => {
  const patch = pickSavedAddress("shipping", SAVED_DELIVERY);
  assert.deepEqual(patch, {
    shipping_address: "TEST-SPITAL-STOP04",
    shipping_address_display: SAVED_DELIVERY.text,
  });
  assert.equal(
    getAddressStatus(patch.shipping_address, patch.shipping_address_display, SAVED_DELIVERY),
    "linked",
  );
});

test("picking an earlier one-off address clears link and copies printed text", () => {
  const patch = pickUsedAddress("shipping", USED_ONE_OFF);
  assert.deepEqual(patch, {
    shipping_address: "",
    shipping_address_display: USED_ONE_OFF.text,
  });
  assert.equal(
    getAddressStatus(patch.shipping_address, patch.shipping_address_display, undefined),
    "one-off",
  );
});

test("inline override keeps link, detects modified status, and reset restores saved text", () => {
  const edited = `${SAVED_DELIVERY.text}\nAttn: Dr. Keller`;
  assert.equal(
    getAddressStatus("TEST-SPITAL-STOP04", edited, SAVED_DELIVERY),
    "modified",
  );

  // Whitespace-only difference counts as identical (matches backend _same_text).
  assert.equal(sameAddressText("Line 1\n  Line 2 ", "line 1\nline 2"), true);

  // Reset to saved restores formatted text while preserving link.
  assert.deepEqual(
    resetToSavedAddress("shipping", "TEST-SPITAL-STOP04", SAVED_DELIVERY),
    {
      shipping_address: "TEST-SPITAL-STOP04",
      shipping_address_display: SAVED_DELIVERY.text,
    },
  );
  // If saved master wasn't loaded, clears display so backend refills on save.
  assert.deepEqual(resetToSavedAddress("shipping", "TEST-SPITAL-STOP04", undefined), {
    shipping_address: "TEST-SPITAL-STOP04",
    shipping_address_display: "",
  });
});

test("useCustomerDefault clears both link and display", () => {
  assert.deepEqual(useCustomerDefault("billing"), {
    billing_address: "",
    billing_address_display: "",
  });
  assert.equal(getAddressStatus("", "", undefined), "default");
});

test("startOneOffAddress clears link (and prior linked snapshot text)", () => {
  assert.deepEqual(startOneOffAddress("shipping", "TEST-SPITAL-STOP04"), {
    shipping_address: "",
    shipping_address_display: "",
  });
  // Already unlinked: keeps whatever the user typed so far.
  assert.deepEqual(startOneOffAddress("shipping", ""), {
    shipping_address: "",
  });
});

test("customer switch clears all 4 address fields on draft", () => {
  const cfg = getDoctypeConfig("sales-order");
  assert.deepEqual(clearDocumentAddresses(cfg.fields), {
    billing_address: "",
    billing_address_display: "",
    shipping_address: "",
    shipping_address_display: "",
  });
});

test("picker filtering excludes disabled entries, separates billing/shipping, and searches", () => {
  const billing = filterSavedAddresses(SAMPLE_BOOK.saved, "billing");
  assert.deepEqual(billing.map((a) => a.address), ["ADDR-INV-01"]);

  const shipping = filterSavedAddresses(SAMPLE_BOOK.saved, "shipping");
  assert.deepEqual(shipping.map((a) => a.address), ["TEST-SPITAL-STOP04"]);

  assert.deepEqual(
    filterSavedAddresses(SAMPLE_BOOK.saved, "shipping", "dock b").map((a) => a.address),
    ["TEST-SPITAL-STOP04"],
  );
  assert.deepEqual(
    filterSavedAddresses(SAMPLE_BOOK.saved, "shipping", "nonexistent"),
    [],
  );

  assert.equal(filterUsedAddresses(SAMPLE_BOOK, "shipping").length, 1);
  assert.equal(filterUsedAddresses(SAMPLE_BOOK, "shipping", "SO-00042").length, 1);
  assert.equal(filterUsedAddresses(SAMPLE_BOOK, "shipping", "SO-99999").length, 0);
  assert.equal(filterUsedAddresses(SAMPLE_BOOK, "billing").length, 0);
  assert.equal(firstAddressLine("\n  Test Hospital \nMain St 1"), "Test Hospital");
});

// ---------------------------------------------------------------------------
// 2. Component SSR rendering checks
// ---------------------------------------------------------------------------

test("submitted read-only view renders clean multiline text, clickable address ID badge, and fallback", () => {
  const html = renderAddresses({
    customer: "CUST-001",
    readOnly: true,
    values: {
      billing_address: "",
      billing_address_display: "",
      shipping_address: "TEST-SPITAL-STOP04",
      shipping_address_display: SAVED_DELIVERY.text,
    },
    onChange: () => {},
  });

  // No textarea chrome in read-only mode.
  assert.equal(html.includes("<textarea"), false);
  // Both columns present side by side.
  assert.ok(html.includes('data-address-kind="billing"'));
  assert.ok(html.includes('data-address-kind="shipping"'));
  // Empty billing shows customer main address fallback.
  assert.ok(html.includes("Customer main address"));
  // Linked shipping shows clickable link to /masters/address/TEST-SPITAL-STOP04 and printed text.
  assert.ok(html.includes('/masters/address/TEST-SPITAL-STOP04'));
  assert.ok(html.includes("TEST-SPITAL-STOP04"));
  assert.ok(html.includes("Radiology, Building B"));
});

test("submitted read-only view omits clickable link when user lacks address read access", () => {
  const html = renderAddresses(
    {
      customer: "CUST-001",
      readOnly: true,
      values: {
        shipping_address: "TEST-SPITAL-STOP04",
        shipping_address_display: SAVED_DELIVERY.text,
      },
      onChange: () => {},
    },
    { restrictions: { unreadable_types: ["address"] } },
  );

  assert.ok(html.includes("TEST-SPITAL-STOP04"));
  assert.equal(html.includes("<a "), false);
  assert.equal(html.includes("/masters/address/"), false);
});

test("draft view with no customer shows muted placeholder", () => {
  const html = renderAddresses({
    customer: "",
    readOnly: false,
    values: {},
    onChange: () => {},
  });
  assert.ok(html.includes("Select a customer to choose or enter addresses."));
  assert.equal(html.includes("<textarea"), false);
});

test("draft view with linked saved address renders preview, label badge, and instructions", () => {
  const html = renderAddresses({
    customer: "CUST-001",
    readOnly: false,
    values: {
      billing_address: "",
      billing_address_display: "",
      shipping_address: "TEST-SPITAL-STOP04",
      shipping_address_display: SAVED_DELIVERY.text,
    },
    initialBook: SAMPLE_BOOK,
    onChange: () => {},
  });

  // Unmodified linked address is collapsed (no textarea), shows instructions + default placeholder on billing.
  assert.equal(html.includes("<textarea"), false);
  assert.ok(html.includes("Customer default — resolved on save"));
  assert.ok(html.includes("Radiology Stop 04 (TEST-SPITAL-STOP04)"));
  assert.ok(html.includes("Deliver via loading dock B before 11:00"));
  assert.ok(html.includes("Change"));
  assert.ok(html.includes("Edit text"));
});

test("draft view auto-opens editor and shows override/one-off badges and reset button", () => {
  const html = renderAddresses({
    customer: "CUST-001",
    readOnly: false,
    values: {
      billing_address: "",
      billing_address_display: "Dr. Example\nLakeside 2\n2000 Town",
      shipping_address: "TEST-SPITAL-STOP04",
      shipping_address_display: `${SAVED_DELIVERY.text}\nAttn: Dr. Keller`,
    },
    initialBook: SAMPLE_BOOK,
    onChange: () => {},
  });

  assert.ok(html.includes("One-off address"));
  assert.ok(html.includes("Modified for this document"));
  assert.ok(html.includes("Reset to saved address"));
  // Both columns auto-opened their textarea editors with room for 5 lines.
  assert.equal((html.match(/<textarea/g) ?? []).length, 2);
  assert.equal((html.match(/rows="5"/g) ?? []).length, 2);
});

test("German locale renders expected translations", () => {
  const html = renderAddresses(
    {
      customer: "CUST-001",
      readOnly: false,
      values: {
        billing_address: "",
        billing_address_display: "Einmalige Adresse Zeile 1",
        shipping_address: "TEST-SPITAL-STOP04",
        shipping_address_display: `${SAVED_DELIVERY.text}\nZusatz`,
      },
      initialBook: SAMPLE_BOOK,
      onChange: () => {},
    },
    { lang: "de" },
  );

  assert.ok(html.includes("Rechnungsadresse"));
  assert.ok(html.includes("Lieferadresse"));
  assert.ok(html.includes("Für diesen Beleg angepasst"));
  assert.ok(html.includes("Einmalige Adresse"));
  assert.ok(html.includes("Auf gespeicherte Adresse zurücksetzen"));
});

test("en, de, and fr locales all define the exact same documentAddresses keys", () => {
  const locales = ["en", "de", "fr"].map((lang) =>
    JSON.parse(
      fs.readFileSync(
        path.join(frontendDir, `src/i18n/locales/${lang}.json`),
        "utf8",
      ),
    ),
  );
  const baseKeys = Object.keys(locales[0].documentAddresses ?? {}).sort();
  assert.ok(baseKeys.length >= 15, "Expected documentAddresses keys in en.json");
  for (const [idx, loc] of locales.entries()) {
    assert.deepEqual(
      Object.keys(loc.documentAddresses ?? {}).sort(),
      baseKeys,
      `Locale index ${idx} mismatch`,
    );
  }
});
