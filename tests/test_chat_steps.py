"""The steps of a chat answer: the model's `step_label` and the stored steps.

Synthetic data only. The chat's tool schemas carry an optional `step_label` that is
taken out of the arguments before a tool runs; stored tool calls and results
come back with the answer they led to when the history is loaded.
"""
import json
import os
import unittest

from tests.test_mcp import _reset_db


class ChatStepTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        os.environ['LAMBDA_ERP_DB'] = _reset_db()
        os.environ['LAMBDA_ERP_AUTO_DEMO'] = '0'
        os.environ['LAMBDA_ERP_PLUGINS'] = ''
        os.environ.setdefault('JWT_SECRET_KEY', 'chat-steps-tests-only')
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

    def _session(self, sid):
        self.db.sql('DELETE FROM "Chat Message" WHERE session_id = ?', [sid])
        self.db.sql('DELETE FROM "Chat Session" WHERE id = ?', [sid])
        self.db.sql('INSERT INTO "Chat Session" (id, user_id) VALUES (?, ?)', [sid, 'anna'])
        self.db.commit()

    def _add(self, sid, role, content, message_type='chat'):
        if not isinstance(content, str):
            content = json.dumps(content)
        self.db.sql('INSERT INTO "Chat Message" (session_id, role, message_type, content) VALUES (?, ?, ?, ?)',
                    [sid, role, message_type, content])
        self.db.commit()

    def test_intent_is_offered_on_every_tool_and_never_reaches_one(self):
        from api import chat
        before = json.dumps(chat.TOOLS, sort_keys=True)
        tools = chat._with_intent(chat.build_tools({'role': 'admin', 'name': 'x'}, native_chat=True))
        self.assertEqual(json.dumps(chat.TOOLS, sort_keys=True), before, 'the shared tool list must not change')
        functions = [t for t in tools if t.get('type') == 'function']
        self.assertTrue(functions)
        for tool in functions:
            props = tool['function']['parameters']['properties']
            self.assertIn('step_label', props, tool['function']['name'])
            self.assertNotIn('step_label', tool['function']['parameters'].get('required', []))
        # No tool has a parameter of its own by that name (it is taken out of every call).
        for tool in chat.build_tools({'role': 'admin', 'name': 'x'}, native_chat=True):
            own = ((tool.get('function') or {}).get('parameters') or {}).get('properties') or {}
            self.assertNotIn('step_label', own, tool['function']['name'])
        # A tool's own `intent` parameter (analytics reports) is left alone.
        analytics = next(t for t in tools if t['function']['name'] == 'create_custom_analytics_report')
        self.assertNotEqual(analytics['function']['parameters']['properties']['intent'].get('maxLength'), chat.INTENT_MAX)
        args = {'doctype': 'sales-invoice', 'intent': 'kept', 'step_label': '  Versand als   eigene Position  '}
        self.assertEqual(chat._pop_intent(args), 'Versand als eigene Position')
        self.assertEqual(args, {'doctype': 'sales-invoice', 'intent': 'kept'})
        self.assertIsNone(chat._pop_intent({'step_label': 42}))
        self.assertEqual(len(chat._pop_intent({'step_label': 'x' * 500})), chat.INTENT_MAX)
        self.assertIn('step_label', chat.build_system_prompt({'role': 'admin', 'name': 'x'}))

    def test_history_returns_each_answers_steps(self):
        from api import chat
        sid = 'steps-1'
        self._session(sid)
        self._add(sid, 'user', 'Change SINV-1')
        self._add(sid, 'tool', {'tool': 'get_document', 'args': {'doctype': 'sales-invoice', 'name': 'SINV-1'},
                                'intent': 'Rechnung ansehen'}, 'tool_call')
        self._add(sid, 'tool', {'type': 'tool_result', 'tool': 'get_document', 'success': True,
                                'summary': '{"name": "SINV-1"}', 'result': {'name': 'SINV-1'}}, 'tool_result')
        self._add(sid, 'tool', {'tool': 'update_document', 'args': {'doctype': 'sales-invoice', 'name': 'SINV-1'}}, 'tool_call')
        self._add(sid, 'tool', {'type': 'tool_result', 'tool': 'update_document', 'success': False,
                                'summary': 'x' * 900, 'error': 'Submitted documents cannot change'}, 'tool_result')
        self._add(sid, 'assistant', 'Could not change it.')
        self._add(sid, 'user', 'Thanks')
        self._add(sid, 'assistant', 'You are welcome.')
        page = chat.load_serialized_chat_history(sid, limit=20)
        answers = [m for m in page['messages'] if m['role'] == 'assistant']
        steps = answers[0]['steps']
        self.assertEqual([s['tool'] for s in steps], ['get_document', 'update_document'])
        self.assertEqual(steps[0]['intent'], 'Rechnung ansehen')
        self.assertTrue(steps[0]['success'])
        self.assertEqual(steps[0]['args'], {'doctype': 'sales-invoice', 'name': 'SINV-1'})
        self.assertFalse(steps[1]['success'])
        self.assertEqual(steps[1]['error'], 'Submitted documents cannot change')
        self.assertLessEqual(len(steps[1]['summary']), chat.STEP_TEXT_MAX + 3)
        self.assertNotIn('result', steps[0], 'the full stored result is not sent')
        self.assertNotIn('steps', answers[1], 'an answer without tool calls has no steps')
        self.assertTrue(all('steps' not in m for m in page['messages'] if m['role'] == 'user'))
        # Steps never reach the conversation the model is given.
        convo = chat.build_conversation(sid)
        self.assertEqual([m['role'] for m in convo], ['user', 'assistant', 'user', 'assistant'])

    def test_a_page_starting_with_an_answer_still_gets_its_steps(self):
        from api import chat
        sid = 'steps-2'
        self._session(sid)
        for i in range(3):
            self._add(sid, 'user', f'question {i}')
            self._add(sid, 'tool', {'tool': 'list_documents', 'args': {'doctype': 'quotation'}}, 'tool_call')
            self._add(sid, 'tool', {'type': 'tool_result', 'tool': 'list_documents', 'success': True, 'summary': '[]'}, 'tool_result')
            self._add(sid, 'assistant', f'answer {i}')
        page = chat.load_serialized_chat_history(sid, limit=3)  # answer 1, question 2, answer 2
        self.assertEqual(page['messages'][0]['content'], 'answer 1')
        self.assertEqual(len(page['messages'][0]['steps']), 1)
        self.assertEqual(len(page['messages'][-1]['steps']), 1)

    def test_an_unanswered_turn_does_not_lend_its_steps_to_the_next(self):
        from api import chat
        sid = 'steps-3'
        self._session(sid)
        self._add(sid, 'user', 'first')
        self._add(sid, 'tool', {'tool': 'get_report', 'args': {}}, 'tool_call')  # turn broke off here
        self._add(sid, 'user', 'second')
        self._add(sid, 'assistant', 'done')
        page = chat.load_serialized_chat_history(sid, limit=20)
        self.assertNotIn('steps', page['messages'][-1])
        # A broken trace row does not cost the history.
        self._add(sid, 'tool', 'not json', 'tool_call')
        self._add(sid, 'assistant', 'still fine')
        page = chat.load_serialized_chat_history(sid, limit=20)
        self.assertEqual(page['messages'][-1]['content'], 'still fine')

    def test_a_real_turn_keeps_the_label_away_from_the_tool_and_stores_it(self):
        import asyncio
        from types import SimpleNamespace as NS
        from unittest.mock import patch
        from api import chat
        sid = 'steps-live'
        self._session(sid)
        seen_args, seen_tools = [], []
        responses = iter([
            (NS(content='', tool_calls=[NS(id='1', function=NS(
                name='get_current_time', arguments=json.dumps({'step_label': 'Datum prüfen'})))]), None),
            (NS(content='Heute ist Dienstag.', tool_calls=[]), None),
        ])

        def turn(client, messages, tools, max_tokens, **kwargs):
            seen_tools.append(tools)
            return next(responses)

        events = []

        async def event(payload):
            events.append(payload)

        async def inline_thread(fn, *args, **kwargs):
            return fn(*args, **kwargs)

        async def run():
            with patch.object(chat, 'OpenAI', return_value=NS()), \
                 patch.object(chat, '_orchestrator_turn', side_effect=turn), \
                 patch.object(chat.asyncio, 'to_thread', new=inline_thread), \
                 patch.object(chat.demo_limiter, 'settle'), \
                 patch.object(chat.demo_limiter, 'reserve', return_value=(None, None)):
                await chat.run_thinking_loop([{'role': 'user', 'content': 'Welcher Tag?'}], event, session_id=sid,
                                             user_info={'name': 'anna', 'role': 'admin'}, max_iterations=3)
        chat.save_chat_message(sid, 'user', 'Welcher Tag?')
        asyncio.run(run())
        offered = {t['function']['name']: t for t in seen_tools[0] if t.get('type') == 'function'}
        self.assertIn('step_label', offered['get_current_time']['function']['parameters']['properties'])
        call = next(e for e in events if e.get('type') == 'tool_call')
        self.assertEqual(call['intent'], 'Datum prüfen')
        self.assertNotIn('step_label', call['args'])
        result = next(e for e in events if e.get('type') == 'tool_result')
        self.assertTrue(result['success'], result)
        # The question and answer are saved by the chat endpoint, not the loop.
        chat.save_chat_message(sid, 'assistant', 'Heute ist Dienstag.')
        steps = [m for m in chat.load_serialized_chat_history(sid)['messages'] if m['role'] == 'assistant'][0]['steps']
        self.assertEqual(steps, [{'tool': 'get_current_time', 'intent': 'Datum prüfen', 'args': {},
                                  'success': True, 'summary': steps[0]['summary']}])

    def test_attachment_only_messages_survive_history_and_run_session_turn(self):
        import asyncio
        from types import SimpleNamespace as NS
        from unittest.mock import patch
        from api import chat
        sid = 'att-only-1'
        self._session(sid)
        chat.save_chat_message(
            sid, 'user', '',
            metadata={'attachments': [{'id': 'a1', 'filename': 'bill.pdf', 'mime_type': 'application/pdf'}]},
        )
        convo = chat.build_conversation(sid)
        self.assertEqual(len(convo), 1)
        self.assertEqual(convo[0]['role'], 'user')
        self.assertIn('bill.pdf', convo[0]['content'])
        self.assertIn('a1', convo[0]['content'])

        seen_messages = []

        def fake_turn(client, messages, tools, max_tokens, **kwargs):
            seen_messages.append(list(messages))
            return NS(content='Saw the PDF.', tool_calls=[]), None

        fake_att = [{'id': 'a1', 'filename': 'bill.pdf', 'mime_type': 'application/pdf', 'data': b'%PDF-1.4'}]
        with patch.dict('os.environ', {'OPENAI_API_KEY': 'test-key'}), \
             patch.object(chat, 'OpenAI', return_value=NS()), \
             patch.object(chat, '_orchestrator_turn', side_effect=fake_turn), \
             patch.object(chat, 'generate_title', side_effect=lambda *a, **k: None), \
             patch('api.attachments.get_attachments_by_ids', return_value=fake_att), \
             patch.object(chat.demo_limiter, 'settle'):
            reply = asyncio.run(chat.run_session_turn(
                sid, '', {'name': 'u1', 'role': 'admin'}, lambda _e: asyncio.sleep(0),
                attachment_ids=['a1'], attachments_user_id='u1',
            ))
        self.assertEqual(reply, 'Saw the PDF.')
        user_msg = seen_messages[0][-1]
        self.assertEqual(user_msg['role'], 'user')
        self.assertIsInstance(user_msg['content'], list)
        self.assertEqual(user_msg['content'][0]['type'], 'file')

        # Follow-up turn still sees the attachment stub from Turn 1.
        chat.save_chat_message(sid, 'user', 'What was the total?')
        convo2 = chat.build_conversation(sid)
        self.assertEqual([m['role'] for m in convo2], ['user', 'assistant', 'user'])
        self.assertIn('bill.pdf', convo2[0]['content'])

    def test_batched_history_eviction_keeps_prefix_stable(self):
        from api import chat
        sid = 'batch-evict-1'
        self._session(sid)
        for i in range(40):
            role = 'user' if i % 2 == 0 else 'assistant'
            chat.save_chat_message(sid, role, f'msg-{i}')
            total = i + 1
            convo = chat.build_conversation(sid, limit=20)
            if total < 30:
                self.assertEqual(convo[0]['content'], 'msg-0', f'total={total}')
                self.assertEqual(len(convo), total)
            elif total < 40:
                self.assertEqual(convo[0]['content'], 'msg-10', f'total={total}')
                self.assertEqual(len(convo), total - 10)
            else:
                self.assertEqual(convo[0]['content'], 'msg-20', f'total={total}')
                self.assertEqual(len(convo), 20)

    def test_manual_title_skips_llm_title_generation(self):
        import asyncio
        from types import SimpleNamespace as NS
        from unittest.mock import Mock, patch
        from api import chat
        sid = 'manual-title-1'
        self._session(sid)
        chat.update_session_title(sid, 'My Custom Chat')
        chat.save_chat_message(sid, 'user', 'Hello there')
        gen = Mock()
        with patch.dict('os.environ', {'OPENAI_API_KEY': 'test-key'}), \
             patch.object(chat, 'OpenAI', return_value=NS()), \
             patch.object(chat, '_orchestrator_turn', return_value=(NS(content='Hi!', tool_calls=[]), None)), \
             patch.object(chat, 'generate_title', new=gen), \
             patch.object(chat.demo_limiter, 'settle'):
            asyncio.run(chat.run_session_turn(
                sid, 'Hello there', {'name': 'u1', 'role': 'admin'}, lambda _e: asyncio.sleep(0),
            ))
        gen.assert_not_called()

    def test_system_prompt_static_prefix_and_no_volatile_counts(self):
        from api import chat
        p1 = chat.build_system_prompt({'full_name': 'Alice', 'role': 'admin'})
        p2 = chat.build_system_prompt({'full_name': 'Bob', 'role': 'admin'})
        marker = '## Current Session & Workspace Context'
        self.assertIn(marker, p1)
        self.assertGreater(p1.index(marker), p1.index('## File Attachments'))
        # Static prefix before dynamic context is byte-identical across users of the same role.
        self.assertEqual(p1.split(marker)[0], p2.split(marker)[0])
        self.assertNotIn('two paths', p1)
        self.assertIn('Answering data questions — three paths', p1)

    def test_session_export_markdown_json_and_access_control(self):
        from fastapi import HTTPException
        from api import chat
        sid = 'export-1'
        self._session(sid)
        chat.update_session_title(sid, 'Rechnung für Müller AG')
        # Set session owner so we can test same-user vs foreign-user access.
        self.db.sql('UPDATE "Chat Session" SET user_id = ? WHERE id = ?', ['u-viewer', sid])
        self.db.commit()

        chat.save_chat_message(
            sid, 'user', 'Book this bill please',
            metadata={'attachments': [{'id': 'att-1', 'filename': 'bill.pdf', 'mime_type': 'application/pdf'}]},
        )
        # Full tool result > 500 chars (UI bubble limit) must appear intact in export.
        long_note = 'DETAIL-' + ('x' * 900)
        self._add(sid, 'tool', {
            'tool': 'create_document',
            'intent': 'Entwurf anlegen',
            'args': {'doctype': 'purchase-invoice', 'data': {'bill_no': 'INV-99'}},
        }, 'tool_call')
        self._add(sid, 'tool', {
            'type': 'tool_result', 'tool': 'create_document', 'success': True,
            'summary': 'short summary',
            'warnings': ['missing_tax_account'],
            'result': {'name': 'PINV-0001', 'note': long_note},
        }, 'tool_result')
        self._add(sid, 'assistant', 'Created PINV-0001.')
        # Orphaned tool call from a turn that crashed before saving a result or answer.
        chat.save_chat_message(sid, 'user', 'Now submit it')
        self._add(sid, 'tool', {
            'tool': 'submit_document', 'args': {'doctype': 'purchase-invoice', 'name': 'PINV-0001'},
        }, 'tool_call')

        viewer = {'name': 'u-viewer', 'role': 'viewer'}
        resp_md = chat.api_export_session(sid, format='markdown', full=False, user=viewer)
        self.assertEqual(resp_md.status_code, 200)
        self.assertIn('filename="rechnung-fur-muller-ag-export-1.md"', resp_md.headers['content-disposition'])
        md = resp_md.body.decode('utf-8')
        self.assertIn('# Chat: Rechnung für Müller AG', md)
        self.assertIn('`export-1`', md)
        self.assertIn('`bill.pdf` (application/pdf, id=`att-1`)', md)
        self.assertIn('### Tool: `create_document` (ok) — Entwurf anlegen', md)
        self.assertIn('"bill_no": "INV-99"', md)
        self.assertIn(long_note, md)
        self.assertIn('missing_tax_account', md)
        self.assertIn('Created PINV-0001.', md)
        self.assertIn('### Tool: `submit_document` (no result recorded)', md)

        # Large tool result is capped by default and kept intact with full=True.
        huge_payload = 'H' * (chat.EXPORT_RESULT_MAX_CHARS + 500)
        self._add(sid, 'tool', {
            'type': 'tool_result', 'tool': 'get_pdf_template', 'success': True,
            'result': {'html': huge_payload},
        }, 'tool_result')
        resp_capped = chat.api_export_session(sid, format='json', full=False, user=viewer)
        data_capped = json.loads(resp_capped.body.decode('utf-8'))
        last_entry = data_capped['entries'][-1]
        self.assertTrue(last_entry['result_truncated'])
        self.assertGreater(last_entry['result_total_chars'], chat.EXPORT_RESULT_MAX_CHARS)
        resp_full = chat.api_export_session(sid, format='json', full=True, user=viewer)
        data_full = json.loads(resp_full.body.decode('utf-8'))
        self.assertFalse(data_full['entries'][-1].get('result_truncated', False))
        self.assertEqual(data_full['entries'][-1]['result']['html'], huge_payload)

        # Demo users are blocked (403); foreign users get 404; bad format gets 422.
        with self.assertRaises(HTTPException) as ctx_demo:
            chat.api_export_session(sid, format='markdown', full=False, user={'name': 'u-viewer', 'role': 'public_manager'})
        self.assertEqual(ctx_demo.exception.status_code, 403)
        with self.assertRaises(HTTPException) as ctx_other:
            chat.api_export_session(sid, format='markdown', full=False, user={'name': 'other-user', 'role': 'manager'})
        self.assertEqual(ctx_other.exception.status_code, 404)
        with self.assertRaises(HTTPException) as ctx_fmt:
            chat.api_export_session(sid, format='xml', full=False, user=viewer)
        self.assertEqual(ctx_fmt.exception.status_code, 422)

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

        # Reversed range is rejected with 422.
        with self.assertRaises(HTTPException) as ctx_rev:
            admin_router.demo_spend_overview(
                from_ts=t_late, to_ts=t_mid, from_date=None, to_date=None,
            )
        self.assertEqual(ctx_rev.exception.status_code, 422)


if __name__ == '__main__':
    unittest.main(verbosity=2)
