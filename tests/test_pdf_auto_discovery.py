"""Automatic PDF context hydration and live schema discovery for PDF templates."""
import copy
import os
import unittest

os.environ.setdefault("JWT_SECRET_KEY", "pdf-auto-discovery-test-secret")
os.environ.setdefault("OPENAI_API_KEY", "sk-test-unused")
from fastapi.testclient import TestClient

from api.main import app
from api.pdf_templates import context_reference
from lambda_erp import permissions
from lambda_erp.database import get_db
from lambda_erp.utils import _dict
from tests.pdf_fixtures import seed_pdf_documents
from tests.test_availability_api import _reset_db
from tests.test_pdf_templates import pdf_text


class PdfRowCopyTests(unittest.TestCase):
    def test_copying_linked_rows_for_billing_frequency_groups(self):
        row = _dict(item_code="A", batch_info=_dict(batch_no="B"))
        self.assertIsNone(row.missing_field)
        self.assertFalse(hasattr(row, "__setstate__"))
        duplicate = copy.deepcopy(row)
        duplicate.batch_info.batch_no = "C"
        self.assertEqual(row.batch_info.batch_no, "B")


class PdfAutoDiscoveryTests(unittest.TestCase):
    def setUp(self):
        os.environ["LAMBDA_ERP_DB"] = _reset_db()
        os.environ["LAMBDA_ERP_AUTO_DEMO"] = "0"
        os.environ["LAMBDA_ERP_PLUGINS"] = ""
        self.client = TestClient(app)
        self.client.__enter__()
        r = self.client.post(
            "/api/auth/register",
            json={
                "email": "auto-pdf@example.com",
                "password": "test-password-123",
                "full_name": "Auto PDF Admin",
            },
        )
        self.assertEqual(r.status_code, 200, r.text)
        self.docs = seed_pdf_documents()

    def tearDown(self):
        self.client.__exit__(None, None, None)
        get_db().conn.close()

    def act(self, name, status=200, **args):
        r = self.client.post("/api/actions/" + name, json=args)
        self.assertEqual(r.status_code, status, r.text)
        return r.json()

    def _seed_batched_delivery_and_invoice(self):
        """Create a batched item + Batch master + Delivery Note + linked Sales Invoice."""
        db = get_db()
        r = self.client.post(
            "/api/masters/item",
            json={
                "item_code": "CAT-LOT",
                "item_name": "Sterile Catheter",
                "stock_uom": "Nos",
                "is_stock_item": 1,
                "has_batch_no": 1,
                "has_expiry_date": 1,
                "standard_rate": 25.0,
            },
        )
        self.assertEqual(r.status_code, 200, r.text)

        # Receive stock at rate 0 (creates Batch LOT-2026-01 with expiry_date cleanly without valuation GL).
        r = self.client.post(
            "/api/documents/stock-entry",
            json={
                "company": "PDF Co",
                "stock_entry_type": "Material Receipt",
                "posting_date": "2026-10-01",
                "items": [
                    {
                        "item_code": "CAT-LOT",
                        "qty": 50,
                        "t_warehouse": "W-PDF",
                        "basic_rate": 0,
                        "batch_no": "LOT-2026-01",
                        "expiry_date": "2028-09-30",
                    },
                    {
                        "item_code": "M-PDF",
                        "qty": 10,
                        "t_warehouse": "W-PDF",
                        "basic_rate": 0,
                    },
                ],
            },
        )
        self.assertEqual(r.status_code, 200, r.text)
        se_name = r.json()["name"]
        r = self.client.post(f"/api/documents/stock-entry/{se_name}/submit")
        self.assertEqual(r.status_code, 200, r.text)
        batch_name = db.get_value("Batch", {"item_code": "CAT-LOT", "batch_no": "LOT-2026-01"}, "name")
        db.set_value("Batch", batch_name, {"manufacturing_date": "2026-09-01"})
        db.commit()

        # Delivery Note with one batched line and one unbatched line.
        r = self.client.post(
            "/api/documents/delivery-note",
            json={
                "customer": "C-PDF",
                "company": "PDF Co",
                "currency": "CHF",
                "posting_date": "2026-10-05",
                "items": [
                    {
                        "item_code": "CAT-LOT",
                        "item_name": "Sterile Catheter",
                        "qty": 5,
                        "rate": 25.0,
                        "warehouse": "W-PDF",
                        "batch_no": "LOT-2026-01",
                        "ignore_pricing_rule": 1,
                    },
                    {
                        "item_code": "M-PDF",
                        "item_name": "Excavator Example",
                        "qty": 1,
                        "rate": 150.0,
                        "warehouse": "W-PDF",
                        "ignore_pricing_rule": 1,
                    },
                ],
            },
        )
        self.assertEqual(r.status_code, 200, r.text)
        dn = r.json()
        r = self.client.post(f"/api/documents/delivery-note/{dn['name']}/submit")
        self.assertEqual(r.status_code, 200, r.text)
        dn = r.json()

        # Non-stock-updating Sales Invoice referencing the Delivery Note lines via dn_detail.
        r = self.client.post(
            "/api/documents/sales-invoice",
            json={
                "customer": "C-PDF",
                "company": "PDF Co",
                "currency": "CHF",
                "posting_date": "2026-10-06",
                "due_date": "2026-11-05",
                "items": [
                    {
                        "item_code": "CAT-LOT",
                        "item_name": "Sterile Catheter",
                        "qty": 5,
                        "rate": 25.0,
                        "delivery_note": dn["name"],
                        "dn_detail": dn["items"][0]["name"],
                        "ignore_pricing_rule": 1,
                    },
                    {
                        "item_code": "M-PDF",
                        "item_name": "Excavator Example",
                        "qty": 1,
                        "rate": 150.0,
                        "delivery_note": dn["name"],
                        "dn_detail": dn["items"][1]["name"],
                        "ignore_pricing_rule": 1,
                    },
                ],
            },
        )
        self.assertEqual(r.status_code, 200, r.text)
        si = r.json()
        return dn, si

    def test_delivery_note_and_invoice_expose_batch_expiry_automatically(self):
        dn, si = self._seed_batched_delivery_and_invoice()

        # Context reference advertises live batch & expiry fields automatically.
        dn_ref = self.act("get_pdf_template", template="standard", doctype="Delivery Note")["context_reference"]
        self.assertIn("items[].batch (Batch):", dn_ref)
        self.assertIn("expiry_date", dn_ref)
        self.assertIn("manufacturing_date", dn_ref)

        si_ref = self.act("get_pdf_template", template="standard", doctype="Sales Invoice")["context_reference"]
        self.assertIn("items[].batch (Batch):", si_ref)
        self.assertIn("items[].delivery_note_item (Delivery Note Item):", si_ref)

        # Delivery Note custom template prints expiry_date and manufacturing_date (and survives unbatched rows).
        dn_html = """<html><body>
        <h1>{{ title }} {{ doc.name }}</h1>
        {% if pdf_state_notice %}<p>{{ pdf_state_notice }}</p>{% endif %}
        <p>{{ party_name }}</p>
        <table>{% for item in items %}
          <tr>
            <td>{{ item.item_name }}</td>
            <td>LOT {{ item.batch_no or 'NONE' }}</td>
            <td>EXP {{ item.expiry_date or 'NONE' }}</td>
            <td>BEXP {{ item.batch.expiry_date or 'NONE' }}</td>
            <td>MFG {{ item.batch.manufacturing_date or 'NONE' }}</td>
          </tr>
        {% endfor %}</table>
        </body></html>"""
        dn_tpl = self.act("create_pdf_template", title="DN Batch Expiry", doctype="Delivery Note", html=dn_html)["template"]
        r = self.client.get(f"/api/pdf-templates/{dn_tpl}/preview?document={dn['name']}")
        self.assertEqual(r.status_code, 200, r.text)
        text = " ".join(pdf_text(r.content).split())
        self.assertIn("LOT LOT-2026-01", text)
        self.assertIn("EXP 2028-09-30", text)
        self.assertIn("BEXP 2028-09-30", text)
        self.assertIn("MFG 2026-09-01", text)
        self.assertIn("LOT NONE", text)  # unbatched second row rendered safely

        # Sales Invoice created from the Delivery Note inherits batch + expiry via dn_detail.
        si_html = """<html><body>
        <h1>{{ title }} {{ doc.name }}</h1>
        {% if pdf_state_notice %}<p>{{ pdf_state_notice }}</p>{% endif %}
        <p>{{ party_name }} {{ currency }}</p>
        <table>{% for item in items %}
          <tr>
            <td>{{ item.item_name }}</td>
            <td>{{ "%.2f"|format(item.amount) }}</td>
            <td>INVLOT {{ item.batch_no or 'NONE' }}</td>
            <td>INVEXP {{ item.batch.expiry_date or 'NONE' }}</td>
          </tr>
        {% endfor %}</table>
        <p>Net {{ "%.2f"|format(doc.net_total) }} Grand {{ "%.2f"|format(doc.grand_total) }}</p>
        </body></html>"""
        si_tpl = self.act("create_pdf_template", title="SI Batch Expiry", doctype="Sales Invoice", html=si_html)["template"]
        r = self.client.get(f"/api/pdf-templates/{si_tpl}/preview?document={si['name']}")
        self.assertEqual(r.status_code, 200, r.text)
        si_text = " ".join(pdf_text(r.content).split())
        self.assertIn("INVLOT LOT-2026-01", si_text)
        self.assertIn("INVEXP 2028-09-30", si_text)

        # Built-in (standard) Delivery Note and Sales Invoice PDFs also print Batch + Exp. out of the box.
        dn_std_resp = self.client.get(f"/api/documents/delivery-note/{dn['name']}/pdf")
        self.assertEqual(dn_std_resp.status_code, 200, dn_std_resp.text[:300])
        dn_std_text = " ".join(pdf_text(dn_std_resp.content).split())
        self.assertIn("Batch LOT-2026-01", dn_std_text)
        self.assertIn("Exp. 2028-09-30", dn_std_text)

        si_std_resp = self.client.get(f"/api/documents/sales-invoice/{si['name']}/pdf")
        self.assertEqual(si_std_resp.status_code, 200, si_std_resp.text[:300])
        si_std_text = " ".join(pdf_text(si_std_resp.content).split())
        self.assertIn("Batch LOT-2026-01", si_std_text)
        self.assertIn("Exp. 2028-09-30", si_std_text)

    def test_document_api_attaches_batch_expiry_and_round_trips_save(self):
        dn, si = self._seed_batched_delivery_and_invoice()

        # Loaded Delivery Note carries batch_expiry_date on its batched line (and omits it on unbatched).
        r_dn = self.client.get(f"/api/documents/delivery-note/{dn['name']}")
        self.assertEqual(r_dn.status_code, 200, r_dn.text)
        dn_items = r_dn.json()["items"]
        self.assertEqual(dn_items[0].get("batch_expiry_date"), "2028-09-30")
        self.assertNotIn("batch_expiry_date", dn_items[1])

        # Loaded Sales Invoice inherits batch_expiry_date from linked dn_detail -> Batch.
        r_si = self.client.get(f"/api/documents/sales-invoice/{si['name']}")
        self.assertEqual(r_si.status_code, 200, r_si.text)
        loaded_si = r_si.json()
        self.assertEqual(loaded_si["items"][0].get("batch_expiry_date"), "2028-09-30")
        self.assertNotIn("batch_expiry_date", loaded_si["items"][1])

        # Saving the draft Sales Invoice back from the form (with batch_expiry_date present) succeeds.
        loaded_si["remarks"] = "Round-trip save with batch_expiry_date"
        r_save = self.client.put(f"/api/documents/sales-invoice/{si['name']}", json=loaded_si)
        self.assertEqual(r_save.status_code, 200, r_save.text)
        self.assertEqual(r_save.json()["items"][0].get("batch_expiry_date"), "2028-09-30")

    def test_internal_columns_of_linked_records_are_neither_offered_nor_printed(self):
        from api.pdf import _INTERNAL_PDF_FIELDS, register_internal_pdf_fields
        dn, _ = self._seed_batched_delivery_and_invoice()
        db = get_db()
        db.ensure_column("Customer", "internal_rating", "TEXT")
        db.ensure_column("Customer", "gln_number", "TEXT")
        saved = {key: set(value) for key, value in _INTERNAL_PDF_FIELDS.items()}
        register_internal_pdf_fields("Customer", "internal_rating")  # as a plugin would
        try:
            db.set_value("Customer", "C-PDF", {"credit_limit": 98765, "internal_rating": "SLOW-PAYER",
                                               "gln_number": "7601000000002"})
            batch_name = db.get_value("Batch", {"item_code": "CAT-LOT", "batch_no": "LOT-2026-01"}, "name")
            db.set_value("Batch", batch_name, "blocked_reason", "RECALL-FSN-77")
            company = db.get_value("Delivery Note", dn["name"], "company")
            db.set_value("Company", company, "default_receivable_account", "SECRET-ACCOUNT-1100")
            db.commit()

            ref = self.act("get_pdf_template", template="standard", doctype="Delivery Note")["context_reference"]
            live = ref[ref.index("Live fields available"):]
            for internal in ("credit_limit", "internal_rating", "blocked_reason", "default_receivable_account"):
                self.assertNotIn(internal, live)
            for visible in ("gln_number", "tax_id", "expiry_date"):
                self.assertIn(visible, live)

            html = """<html><body><h1>{{ title }} {{ doc.name }}</h1>
            {% if pdf_state_notice %}<p>{{ pdf_state_notice }}</p>{% endif %}
            <p>{{ company_name }} {{ party_name }}</p>
            {% for item in items %}<p>{{ item.item_name }}</p>{% endfor %}
            <p>GLN:{{ party_info.gln_number }} LIMIT:{{ party_info.credit_limit }} RATING:{{ party_info.internal_rating }}
            ACC:{{ company_info.default_receivable_account }}</p>
            {% for item in items %}<p>REASON:{{ item.batch.blocked_reason }} EXP:{{ item.batch.expiry_date }}</p>{% endfor %}
            </body></html>"""
            tpl = self.act("create_pdf_template", title="Internal fields", doctype="Delivery Note", html=html)["template"]
            r = self.client.get(f"/api/pdf-templates/{tpl}/preview?document={dn['name']}")
            self.assertEqual(r.status_code, 200, r.text)
            text = " ".join(pdf_text(r.content).split())
            self.assertIn("7601000000002", text)
            for secret in ("98765", "SLOW-PAYER", "RECALL-FSN-77", "SECRET-ACCOUNT-1100"):
                self.assertNotIn(secret, text)
        finally:
            _INTERNAL_PDF_FIELDS.clear()
            _INTERNAL_PDF_FIELDS.update(saved)

    def test_linked_records_outside_the_record_scope_only_give_the_letterhead_fields(self):
        from lambda_erp import permissions
        from api.pdf import _load_linked_rows
        db = get_db()
        db.ensure_column("Customer", "gln_number", "TEXT")
        db.set_value("Customer", "C-PDF", {"gln_number": "7601000000003", "address": "Seestrasse 1"})
        db.commit()
        baseline = ("customer_name", "address")

        def load(scope):
            restrictions = {"hidden": frozenset(), "permissions": {"default": None, "doctypes": {}}, "scope": scope}
            with permissions.acting_as({"user_id": "scoped@example.com", "restrictions": restrictions}):
                return _load_linked_rows(db, "Customer", {"C-PDF"}, baseline_fields=baseline).get("C-PDF", {})

        inside = load({"customer": frozenset({"C-PDF"})})
        self.assertEqual(inside.get("gln_number"), "7601000000003")  # full row inside the scope
        outside = load({"customer": frozenset({"C-OTHER"})})
        self.assertEqual(set(outside) - {"name"}, set(baseline))      # letterhead fields only
        self.assertEqual(outside["address"], "Seestrasse 1")
        self.assertNotIn("gln_number", outside)

    def test_link_field_named_like_an_existing_context_variable_does_not_break_rendering(self):
        from api.services import DOCUMENT_CLASSES
        dn, _ = self._seed_batched_delivery_and_invoice()
        cls = DOCUMENT_CLASSES["Delivery Note"]
        original = getattr(cls, "LINK_FIELDS", None)
        # A plugin link field "party" would produce "party_info", which the renderer already provides.
        cls.LINK_FIELDS = {**(original or {}), "party": "Customer"}
        try:
            # The preview renders afresh (a submitted document's own PDF is served from its archive).
            html = """<html><body><h1>{{ title }} {{ doc.name }}</h1>
            {% if pdf_state_notice %}<p>{{ pdf_state_notice }}</p>{% endif %}
            <p>{{ company_name }} {{ party_name }} {{ party_info.customer_name }}</p>
            {% for item in items %}<p>{{ item.item_name }}</p>{% endfor %}</body></html>"""
            tpl = self.act("create_pdf_template", title="Collision", doctype="Delivery Note", html=html)["template"]
            r = self.client.get(f"/api/pdf-templates/{tpl}/preview?document={dn['name']}")
            self.assertEqual(r.status_code, 200, r.text)
            # party_info is still the customer's record, not replaced by the plugin link.
            self.assertIn("Ada Example Ada Example", " ".join(pdf_text(r.content).split()))
        finally:
            if original is None:
                del cls.LINK_FIELDS
            else:
                cls.LINK_FIELDS = original

    def test_plugin_added_columns_are_auto_discovered_and_printable(self):
        dn, _ = self._seed_batched_delivery_and_invoice()
        db = get_db()
        # Simulate plugin migrations adding columns to document, line, and linked masters.
        db.ensure_column("Delivery Note", "custom_dispatch_note", "TEXT")
        db.ensure_column("Delivery Note Item", "custom_line_tag", "TEXT")
        db.ensure_column("Batch", "sterilisation_code", "TEXT")
        db.ensure_column("Item", "udi_di", "TEXT")
        db.ensure_column("Customer", "gln_number", "TEXT")

        db.set_value("Delivery Note", dn["name"], "custom_dispatch_note", "COLD-CHAIN-A")
        db.set_value("Delivery Note Item", dn["items"][0]["name"], "custom_line_tag", "TAG-42")
        batch_name = db.get_value("Batch", {"item_code": "CAT-LOT", "batch_no": "LOT-2026-01"}, "name")
        db.set_value("Batch", batch_name, "sterilisation_code", "EO-991")
        db.set_value("Item", "CAT-LOT", "udi_di", "07612345678901")
        db.set_value("Customer", "C-PDF", "gln_number", "7601000000001")
        db.commit()

        # Context reference discovers all 5 new columns with zero code changes.
        ref = self.act("get_pdf_template", template="standard", doctype="Delivery Note")["context_reference"]
        for col in ("custom_dispatch_note", "custom_line_tag", "sterilisation_code", "udi_di", "gln_number"):
            self.assertIn(col, ref)

        # And a custom template immediately prints all 5 values.
        html = """<html><body>
        <h1>{{ title }} {{ doc.name }}</h1>
        {% if pdf_state_notice %}<p>{{ pdf_state_notice }}</p>{% endif %}
        <p>{{ party_name }} GLN:{{ party_info.gln_number }} NOTE:{{ doc.custom_dispatch_note }}</p>
        <table>{% for item in items %}
          <tr>
            <td>{{ item.item_name }}</td>
            <td>{{ item.custom_line_tag }}</td>
            <td>{{ item.batch.sterilisation_code }}</td>
            <td>{{ item.item.udi_di }}</td>
          </tr>
        {% endfor %}</table>
        </body></html>"""
        tpl = self.act("create_pdf_template", title="Plugin Fields", doctype="Delivery Note", html=html)["template"]
        r = self.client.get(f"/api/pdf-templates/{tpl}/preview?document={dn['name']}")
        self.assertEqual(r.status_code, 200, r.text)
        text = " ".join(pdf_text(r.content).split())
        for expected in ("COLD-CHAIN-A", "TAG-42", "EO-991", "07612345678901", "7601000000001"):
            self.assertIn(expected, text)

    def test_hidden_linked_master_fields_are_redacted_from_reference_and_pdf(self):
        # Register a sensitive field on Item (e.g. a cost field) and test under a restricted profile.
        permissions.register_sensitive_fields("Item", {"standard_rate": "cost"})
        try:
            restrictions = {
                "hidden": frozenset({"cost"}),
                "permissions": {"default": None, "doctypes": {}},
                "scope": {},
            }
            with permissions.acting_as({"user_id": "restricted@example.com", "restrictions": restrictions}):
                ref = context_reference("Delivery Note")
                # Item's standard_rate must NOT be advertised to this restricted profile.
                item_line = next(line for line in ref.splitlines() if line.startswith("- items[].item (Item):"))
                self.assertNotIn("standard_rate", item_line)
                self.assertIn("item_name", item_line)

                # And rendering a template that tries to print {{ item.item.standard_rate }} must redact it.
                from api import pdf
                from api.services import load_document
                dn_doc = load_document("delivery-note", self.docs["Delivery Note"])
                # Give M-PDF a distinctive standard_rate so we can prove it's absent from the rendered PDF.
                get_db().set_value("Item", "M-PDF", "standard_rate", 9876.54)
                get_db().commit()
                from api.pdf_templates import Layout
                lay = Layout(
                    "test-redact",
                    "Test Redact",
                    """<html><body>
                    <h1>{{ title }} {{ doc.name }}</h1>
                    {% if pdf_state_notice %}<p>{{ pdf_state_notice }}</p>{% endif %}
                    <p>{{ party_name }}</p>
                    {% for item in items %}<p>{{ item.item_name }} SECRET:{{ item.item.standard_rate or 'HIDDEN' }}</p>{% endfor %}
                    </body></html>""",
                )
                rendered = pdf.render_pdf_for("Delivery Note", dn_doc["name"], dn_doc, lay)
                text = " ".join(pdf_text(rendered.data).split())
                self.assertIn("SECRET:HIDDEN", text)
                self.assertNotIn("9876.54", text)
        finally:
            permissions.SENSITIVE_FIELDS.get("Item", {}).get("", {}).pop("standard_rate", None)


if __name__ == "__main__":
    unittest.main(verbosity=2)
