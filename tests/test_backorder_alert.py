"""Tests for deliverable backorder alerts on Goods Receipt submission."""
import datetime
import unittest

from tests import test_document_requirements as fixtures
from api import services
from lambda_erp import permissions


def _day(offset: int) -> str:
    return (datetime.date.today() + datetime.timedelta(days=offset)).isoformat()


class BackorderAlertOnReceiptTest(unittest.TestCase):
    tearDown = fixtures.RequirementsTest.tearDown

    def setUp(self):
        fixtures.RequirementsTest.setUp(self)
        self.db.insert("Supplier", {"name": "SUP", "supplier_name": "Example Supplier AG", "default_currency": "USD"})
        self.db.insert("Customer", {"name": "D", "customer_name": "Example Clinic AG", "default_currency": "USD"})

    def _post(self, slug: str, data: dict) -> dict:
        doc = services.create_document(slug, data)
        return services.submit_document(slug, doc["name"])

    def _sales_order(self, qty: float, customer: str = "C", warehouse: str = "A", delivery_date: str | None = None):
        return self._post("sales-order", {
            "company": "Test Co",
            "customer": customer,
            "transaction_date": "2026-11-12",
            "delivery_date": delivery_date or _day(7),
            "items": [{"item_code": "S", "qty": qty, "rate": 20, "warehouse": warehouse}],
        })

    def test_purchase_receipt_reports_deliverable_backorders(self):
        so1 = self._sales_order(qty=5, customer="C", delivery_date=_day(3))
        so2 = self._sales_order(qty=4, customer="D", delivery_date=_day(10))

        # Receiving 7 units satisfies all 5 of so1 (earlier due date) and 2 of so2.
        receipt = self._post("purchase-receipt", {
            "company": "Test Co",
            "supplier": "SUP",
            "posting_date": "2026-11-12",
            "items": [{"item_code": "S", "qty": 7, "rate": 10, "warehouse": "A"}],
        })
        alerts = receipt.get("_deliverable_backorders")
        self.assertIsInstance(alerts, list)
        self.assertEqual(len(alerts), 2)
        self.assertEqual(alerts[0]["sales_order"], so1["name"])
        self.assertEqual(alerts[0]["deliverable_qty"], 5.0)
        self.assertEqual(alerts[0]["open_qty"], 5.0)
        self.assertEqual(alerts[1]["sales_order"], so2["name"])
        self.assertEqual(alerts[1]["deliverable_qty"], 2.0)
        self.assertEqual(alerts[1]["open_qty"], 4.0)

    def test_purchase_receipt_omits_key_when_no_waiting_orders(self):
        receipt = self._post("purchase-receipt", {
            "company": "Test Co",
            "supplier": "SUP",
            "posting_date": "2026-11-12",
            "items": [{"item_code": "S", "qty": 5, "rate": 10, "warehouse": "A"}],
        })
        self.assertNotIn("_deliverable_backorders", receipt)

    def test_purchase_receipt_ignores_backorders_in_other_warehouse(self):
        self._sales_order(qty=5, customer="C", warehouse="A")
        # Receiving into warehouse B does not make warehouse A order deliverable.
        receipt = self._post("purchase-receipt", {
            "company": "Test Co",
            "supplier": "SUP",
            "posting_date": "2026-11-12",
            "items": [{"item_code": "S", "qty": 5, "rate": 10, "warehouse": "B"}],
        })
        self.assertNotIn("_deliverable_backorders", receipt)

    def test_stock_entry_material_receipt_reports_backorders_but_issue_does_not(self):
        so = self._sales_order(qty=3, customer="C", warehouse="A")
        entry = self._post("stock-entry", {
            "company": "Test Co",
            "stock_entry_type": "Material Receipt",
            "items": [{"item_code": "S", "qty": 3, "basic_rate": 10, "t_warehouse": "A"}],
        })
        alerts = entry.get("_deliverable_backorders") or []
        self.assertEqual(len(alerts), 1)
        self.assertEqual(alerts[0]["sales_order"], so["name"])
        self.assertEqual(alerts[0]["deliverable_qty"], 3.0)

        # Issuing stock out does not trigger a receipt backorder alert.
        issue = self._post("stock-entry", {
            "company": "Test Co",
            "stock_entry_type": "Material Issue",
            "items": [{"item_code": "S", "qty": 1, "basic_rate": 10, "s_warehouse": "A"}],
        })
        self.assertNotIn("_deliverable_backorders", issue)

    def test_purchase_invoice_only_alerts_when_update_stock_enabled(self):
        so = self._sales_order(qty=4, customer="C", warehouse="A")

        # Purchase Invoice with update_stock=0 does not move stock -> no alert.
        pi_no_stock = self._post("purchase-invoice", {
            "company": "Test Co",
            "supplier": "SUP",
            "posting_date": "2026-11-12",
            "update_stock": 0,
            "items": [{"item_code": "S", "qty": 4, "rate": 10, "warehouse": "A"}],
        })
        self.assertNotIn("_deliverable_backorders", pi_no_stock)

        # Purchase Invoice with update_stock=1 receives stock -> alert attached.
        pi_stock = self._post("purchase-invoice", {
            "company": "Test Co",
            "supplier": "SUP",
            "posting_date": "2026-11-12",
            "update_stock": 1,
            "items": [{"item_code": "S", "qty": 4, "rate": 10, "warehouse": "A"}],
        })
        alerts = pi_stock.get("_deliverable_backorders") or []
        self.assertEqual(len(alerts), 1)
        self.assertEqual(alerts[0]["sales_order"], so["name"])
        self.assertEqual(alerts[0]["deliverable_qty"], 4.0)

    def test_respects_permissions_and_customer_record_scope(self):
        so_c = self._sales_order(qty=2, customer="C", delivery_date=_day(2))
        self._sales_order(qty=2, customer="D", delivery_date=_day(3))

        # User without Sales Order read permission: submit succeeds, alert omitted.
        no_so_restrictions = {
            "profile": "Warehouse Only",
            "hidden": frozenset(),
            "permissions": {
                "default": None,
                "doctypes": {"Sales Order": frozenset()},
            },
            "scope": None,
        }
        pr1 = services.create_document("purchase-receipt", {
            "company": "Test Co",
            "supplier": "SUP",
            "posting_date": "2026-11-12",
            "items": [{"item_code": "S", "qty": 4, "rate": 10, "warehouse": "A"}],
        })
        with permissions.acting_as({"restrictions": no_so_restrictions}):
            submitted = services.submit_document("purchase-receipt", pr1["name"])
        self.assertNotIn("_deliverable_backorders", submitted)

        # Customer-scoped user (only customer C): only sees customer C's order.
        scoped_restrictions = permissions.load_restrictions(None, {"customer": ["C"]})
        pr2 = services.create_document("purchase-receipt", {
            "company": "Test Co",
            "supplier": "SUP",
            "posting_date": "2026-11-12",
            "items": [{"item_code": "S", "qty": 1, "rate": 10, "warehouse": "A"}],
        })
        with permissions.acting_as({"restrictions": scoped_restrictions}):
            submitted_scoped = services.submit_document("purchase-receipt", pr2["name"])
        alerts = submitted_scoped.get("_deliverable_backorders") or []
        self.assertEqual([a["sales_order"] for a in alerts], [so_c["name"]])

    def test_validate_document_input_strips_deliverable_backorders(self):
        doctype, cls = services.get_document_class("purchase-receipt")
        cleaned = services._validate_document_input(doctype, cls, {
            "company": "Test Co",
            "supplier": "SUP",
            "_deliverable_backorders": [{"sales_order": "SO-0001"}],
        })
        self.assertNotIn("_deliverable_backorders", cleaned)
        self.assertEqual(cleaned["supplier"], "SUP")


if __name__ == "__main__":
    unittest.main()
