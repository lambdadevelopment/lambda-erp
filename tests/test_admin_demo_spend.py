"""Admin token spend overview (/admin/demo-spend): fixed windows and a custom period.

Synthetic data only. Run:
    python -m tests.test_admin_demo_spend
    LAMBDA_ERP_TEST_DB=postgresql://... python -m tests.test_admin_demo_spend
"""
import os
import unittest

from tests.test_mcp import _reset_db


class AdminDemoSpendTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        os.environ['LAMBDA_ERP_DB'] = _reset_db()
        os.environ['LAMBDA_ERP_AUTO_DEMO'] = '0'
        os.environ['LAMBDA_ERP_PLUGINS'] = ''
        os.environ.setdefault('JWT_SECRET_KEY', 'admin-spend-tests-only')
        os.environ.setdefault('OPENAI_API_KEY', 'not-used')
        from fastapi.testclient import TestClient
        from api.main import app
        from lambda_erp.database import get_db
        cls.client = TestClient(app)
        cls.client.__enter__()
        cls.db = get_db()

    @classmethod
    def tearDownClass(cls):
        cls.client.__exit__(None, None, None)

    def test_demo_spend_overview_custom_range_and_30d_window(self):
        from datetime import datetime, timezone
        from fastapi import HTTPException
        from api import demo_limits
        from api.routers import admin as admin_router

        demo_limits._schema_ready = False
        demo_limits.init_schema()
        db = self.db

        t_old = datetime(2026, 11, 1, 12, 0, tzinfo=timezone.utc).timestamp()
        t_mid = datetime(2026, 12, 5, 10, 0, tzinfo=timezone.utc).timestamp()
        t_late = datetime(2026, 12, 10, 15, 0, tzinfo=timezone.utc).timestamp()
        for ts, role, provider, cost, ptok, ctok in (
            (t_old, 'admin', 'openai', 1.25, 1000, 200),
            (t_mid, 'public_manager', 'azure_foundry', 0.50, 500, 100),
            (t_mid + 60, 'admin', 'azure_foundry', 2.00, 2000, 400),
            (t_late, 'admin', 'openai', 3.00, 3000, 600),
        ):
            db.conn.execute(
                'INSERT INTO "Demo Spend Log" '
                '(ts, ip, role, provider, model, prompt_tokens, completion_tokens, cost_usd, session_id) '
                'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
                (ts, '127.0.0.1', role, provider, 'gpt-6.1-sol', ptok, ctok, cost, 's1'),
            )
        db.conn.commit()

        # Default response includes 5m, 30d, and 1y windows and omits custom when no bounds passed.
        base = admin_router.demo_spend_overview(from_ts=None, to_ts=None, from_date=None, to_date=None)
        for win in ('5m', '1h', '24h', '7d', '30d', '1y'):
            self.assertIn(win, base['windows'])
        self.assertNotIn('custom', base)

        # Custom range via from_ts/to_ts selects only the mid rows.
        res_ts = admin_router.demo_spend_overview(
            from_ts=t_mid - 10, to_ts=t_mid + 3600, from_date=None, to_date=None,
        )
        custom = res_ts['custom']
        self.assertAlmostEqual(custom['total_usd'], 2.50)
        self.assertAlmostEqual(custom['demo_usd'], 0.50)
        self.assertEqual(custom['call_count'], 2)
        self.assertEqual(custom['prompt_tokens'], 2500)
        self.assertEqual(custom['completion_tokens'], 500)
        self.assertIn('azure_foundry', custom['by_provider'])
        self.assertNotIn('openai', custom['by_provider'])

        # Custom range via YYYY-MM-DD from_date/to_date (inclusive full day UTC).
        res_date = admin_router.demo_spend_overview(
            from_ts=None, to_ts=None, from_date='2026-12-05', to_date='2026-12-10',
        )
        self.assertAlmostEqual(res_date['custom']['total_usd'], 5.50)
        self.assertEqual(res_date['custom']['call_count'], 3)
        self.assertAlmostEqual(res_date['custom']['hours'], 6 * 24.0)

        # The last second of the end day counts, the next day does not (exclusive end).
        last_second = datetime(2026, 12, 10, 23, 59, 59, 500000, tzinfo=timezone.utc).timestamp()
        next_day = datetime(2026, 12, 11, 0, 0, 0, tzinfo=timezone.utc).timestamp()
        for ts, cost in ((last_second, 0.25), (next_day, 7.00)):
            db.conn.execute(
                'INSERT INTO "Demo Spend Log" '
                '(ts, ip, role, provider, model, prompt_tokens, completion_tokens, cost_usd, session_id) '
                'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
                (ts, '127.0.0.1', 'admin', 'openai', 'gpt-6.1-sol', 10, 1, cost, 's2'),
            )
        db.conn.commit()
        edge = admin_router.demo_spend_overview(
            from_ts=None, to_ts=None, from_date='2026-12-05', to_date='2026-12-10',
        )['custom']
        self.assertAlmostEqual(edge['total_usd'], 5.75)
        self.assertEqual(edge['call_count'], 4)
        # The frontend sends the end of a picked day as the next midnight (exclusive).
        by_ts = admin_router.demo_spend_overview(
            from_ts=t_mid - 10, to_ts=next_day, from_date=None, to_date=None,
        )['custom']
        self.assertAlmostEqual(by_ts['total_usd'], 5.75)

        with self.assertRaises(HTTPException) as ctx_nan:
            admin_router.demo_spend_overview(from_ts=float('nan'), to_ts=None, from_date=None, to_date=None)
        self.assertEqual(ctx_nan.exception.status_code, 422)

        # Reversed range is rejected with 422.
        with self.assertRaises(HTTPException) as ctx_rev:
            admin_router.demo_spend_overview(
                from_ts=t_late, to_ts=t_mid, from_date=None, to_date=None,
            )
        self.assertEqual(ctx_rev.exception.status_code, 422)


if __name__ == '__main__':
    unittest.main(verbosity=2)
