"""Supplier invoice number & date (bill_no, bill_date) on Purchase Invoice.

Synthetic data only; runs on SQLite (temp file) or on Postgres when
LAMBDA_ERP_TEST_DB is set.
"""
import unittest

from api import services
from lambda_erp.accounting.purchase_invoice import make_purchase_return
from lambda_erp.exceptions import ValidationError
from lambda_erp.stock.purchase_receipt import make_purchase_invoice_from_purchase_receipt
from tests import test_document_requirements as fixtures


class PurchaseInvoiceBillNoTest(unittest.TestCase):
    tearDown = fixtures.RequirementsTest.tearDown

    def setUp(self):
        fixtures.RequirementsTest.setUp(self)
        self.db.insert("Supplier", {"name": "SUP-1", "supplier_name": "Supplier One", "default_currency": "USD"})
        self.db.insert("Supplier", {"name": "SUP-2", "supplier_name": "Supplier Two", "default_currency": "USD"})
        self.db.insert("Item", {"name": "SVC", "item_name": "Service", "is_stock_item": 0, "standard_rate": 50})
        self.db.commit()

    def _pi_payload(self, supplier="SUP-1", bill_no=None, bill_date=None, posting_date="2026-12-01", **extra):
        data = {
            "company": "Test Co",
            "supplier": supplier,
            "posting_date": posting_date,
            "items": [{"item_code": "SVC", "qty": 1, "rate": 50}],
            **extra,
        }
        if bill_no is not None:
            data["bill_no"] = bill_no
        if bill_date is not None:
            data["bill_date"] = bill_date
        return data

    def test_persist_trim_due_date_and_search(self):
        created = services.create_document(
            "purchase-invoice",
            self._pi_payload(bill_no="  00-TL-RE-20261129-RC  ", bill_date="2026-11-29", posting_date="2026-12-01"),
        )
        self.assertEqual(created["bill_no"], "00-TL-RE-20261129-RC")
        self.assertEqual(created["bill_date"], "2026-11-29")
        # Due date defaults from bill_date when bill_date is set and due_date omitted.
        self.assertEqual(str(created["due_date"])[:10], "2026-12-29")

        submitted = services.submit_document("purchase-invoice", created["name"])
        self.assertEqual(submitted["bill_no"], "00-TL-RE-20261129-RC")
        self.assertEqual(submitted["bill_date"], "2026-11-29")

        # Searchable via default list_documents search without explicit search_fields.
        found = services.list_documents("purchase-invoice", filters={"search": "TL-RE-20261129"})
        self.assertEqual([row["name"] for row in found], [submitted["name"]])
        self.assertIn("bill_no", services.document_search_columns(self.db, "purchase-invoice"))

        # Empty/whitespace bill_no normalizes to None and stays optional.
        informal = services.create_document("purchase-invoice", self._pi_payload(bill_no="   ", bill_date=""))
        self.assertIsNone(informal["bill_no"])
        self.assertIsNone(informal["bill_date"])
        self.assertEqual(str(informal["due_date"])[:10], "2026-12-31")
        self.assertEqual(services.submit_document("purchase-invoice", informal["name"])["docstatus"], 1)

    def test_duplicate_bill_no_guard_and_exemptions(self):
        first = services.create_document(
            "purchase-invoice",
            self._pi_payload(supplier="SUP-1", bill_no="TL-RE-20261129-RC"),
        )
        # Two drafts created before submit: first submits, second must fail on submit.
        second_draft = services.create_document(
            "purchase-invoice",
            self._pi_payload(supplier="SUP-1", bill_no="  tl-re-20261129-rc "),
        )
        services.submit_document("purchase-invoice", first["name"])

        with self.assertRaisesRegex(ValidationError, "Duplicate supplier invoice number"):
            services.submit_document("purchase-invoice", second_draft["name"])

        # Creating a brand-new draft with an already-submitted bill_no also raises immediately.
        with self.assertRaisesRegex(ValidationError, "Duplicate supplier invoice number"):
            services.create_document(
                "purchase-invoice",
                self._pi_payload(supplier="SUP-1", bill_no="TL-RE-20261129-RC"),
            )

        # Different supplier with the same bill_no is allowed.
        other_supplier = services.create_document(
            "purchase-invoice",
            self._pi_payload(supplier="SUP-2", bill_no="TL-RE-20261129-RC"),
        )
        self.assertEqual(services.submit_document("purchase-invoice", other_supplier["name"])["docstatus"], 1)

        # Debit note (is_return=1) referencing the same bill_no is exempt.
        debit_note = make_purchase_return(first["name"])
        debit_note.bill_no = "TL-RE-20261129-RC"
        debit_note.save()
        debit_note.submit()
        self.assertEqual(debit_note.docstatus, 1)
        self.assertEqual(debit_note.bill_no, "TL-RE-20261129-RC")

        # Cancel both the debit note and the original invoice -> replacement with same bill_no is allowed.
        services.cancel_document("purchase-invoice", debit_note.name)
        services.cancel_document("purchase-invoice", first["name"])
        replacement = services.create_document(
            "purchase-invoice",
            self._pi_payload(supplier="SUP-1", bill_no="TL-RE-20261129-RC"),
        )
        self.assertEqual(services.submit_document("purchase-invoice", replacement["name"])["docstatus"], 1)

    def test_purchase_receipt_to_purchase_invoice_allows_setting_bill_no(self):
        pr = services.create_document(
            "purchase-receipt",
            {
                "company": "Test Co",
                "supplier": "SUP-1",
                "posting_date": "2026-11-28",
                "items": [{"item_code": "S", "qty": 5, "rate": 12, "warehouse": "A"}],
            },
        )
        services.submit_document("purchase-receipt", pr["name"])

        draft = make_purchase_invoice_from_purchase_receipt(pr["name"])
        draft.save()
        updated = services.update_document(
            "purchase-invoice",
            draft.name,
            {"bill_no": "SUP-INV-0042", "bill_date": "2026-11-29"},
        )
        self.assertEqual(updated["bill_no"], "SUP-INV-0042")
        self.assertEqual(updated["bill_date"], "2026-11-29")

        submitted = services.submit_document("purchase-invoice", draft.name)
        self.assertEqual(submitted["docstatus"], 1)
        self.assertEqual(submitted["bill_no"], "SUP-INV-0042")
        self.assertEqual(submitted["bill_date"], "2026-11-29")

    def test_pdf_header_includes_bill_no_and_bill_date(self):
        from unittest.mock import patch
        from api import pdf

        created = services.create_document(
            "purchase-invoice",
            self._pi_payload(bill_no="TL-RE-20261129-RC", bill_date="2026-11-29"),
        )
        doc_plain = {
            **dict(created),
            "items": [dict(i) for i in created.get("items") or []],
            "taxes": [dict(t) for t in created.get("taxes") or []],
        }
        captured = {}

        def fake_finish(doctype, name, context, file, layout, blocked):
            captured["context"] = context
            captured["html"] = pdf._jinja_env.get_template(file).render(**context)
            return b"%PDF-1.4 fake"

        contract = {"status": "draft", "notice": None, "warnings": []}
        with patch.object(pdf, "_finish", side_effect=fake_finish):
            pdf._render_commercial_pdf(
                "Purchase Invoice", created["name"], doc_plain, contract, None, False
            )

        meta = {m["label"]: m["value"] for m in captured["context"]["meta_fields"]}
        self.assertEqual(meta.get("Supplier Invoice No."), "TL-RE-20261129-RC")
        self.assertEqual(meta.get("Supplier Invoice Date"), "2026-11-29")
        self.assertIn("TL-RE-20261129-RC", captured["html"])
        self.assertIn("2026-11-29", captured["html"])


if __name__ == "__main__":
    unittest.main()
