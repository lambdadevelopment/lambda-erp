"""Regression checks for model billing and the Sol tool-call request contract.

Run with python -m tests.test_llm_pricing; no external API calls are made.
"""
from types import SimpleNamespace as NS
import asyncio
from contextlib import nullcontext
import unittest
from unittest.mock import Mock, patch

from api.providers import cost_of_openai_call, get_openai_rates


class PricingTests(unittest.TestCase):
    def test_transcription_measures_browser_webm_without_usage(self):
        from io import BytesIO
        import av
        from api import chat
        # Browser-style WebM has no final duration in its header.
        clip = BytesIO()
        with av.open(clip, "w", format="webm", options={"live": "1"}) as container:
            stream = container.add_stream("libopus", rate=48000)
            for _ in range(50):
                frame = av.AudioFrame(format="s16", layout="mono", samples=960)
                frame.planes[0].update(bytes(1920))
                frame.sample_rate = 48000
                container.mux(stream.encode(frame))
            container.mux(stream.encode(None))
        with patch.dict("os.environ", {"OPENAI_API_KEY": "test-not-used"}), patch.object(chat, "OpenAI") as sdk:
            sdk.return_value.audio.transcriptions.create.return_value = NS(text="Zwei Stück")
            text, seconds = chat.transcribe_audio(clip.getvalue(), "webm")
        self.assertEqual(text, "Zwei Stück")
        self.assertAlmostEqual(seconds, 1)
        self.assertAlmostEqual(chat.cost_of_transcription(chat.TRANSCRIPTION_MODEL, seconds), .000075)

    def test_standard_usage_both_api_shapes(self):
        # 10K input: 6K normal + 4K cached; 2K output, including reasoning.
        expected = {"gpt-6.2-astra": .1296, "gpt-6.2-sol": .0324, "gpt-6-astra": .164, "gpt-6.1-sol": .0324,
                    "gpt-6.1-terra": .0162, "gpt-6-luna": .00164}
        for model, dollars in expected.items():
            for usage in (
                NS(prompt_tokens=10_000, completion_tokens=2_000,
                   prompt_tokens_details=NS(cached_tokens=4_000)),
                NS(input_tokens=10_000, output_tokens=2_000,
                   input_tokens_details=NS(cached_tokens=4_000)),
            ):
                with self.subTest(model=model, usage=usage):
                    self.assertAlmostEqual(cost_of_openai_call(model, usage), dollars)

    def test_long_context_charges_entire_request_including_cache(self):
        # Most input is cached, but the TOTAL input still crosses the boundary.
        usage = NS(input_tokens=300_000, output_tokens=1_000,
                   input_tokens_details=NS(cached_tokens=290_000))
        expected = {"gpt-6.2-astra": .452, "gpt-6.2-sol": .113, "gpt-6-astra": .855, "gpt-6.1-sol": .113,
                    "gpt-6.1-terra": .0565, "gpt-6-luna": .00855}
        for model, dollars in expected.items():
            with self.subTest(model=model):
                self.assertAlmostEqual(cost_of_openai_call(model, usage), dollars)
                short = get_openai_rates(model, 272_000)
                long = get_openai_rates(model, 272_001)
                for key in ("input", "cached_input", "cache_write", "cache_write_12h"):
                    self.assertEqual(long[key], short[key] * 2)
                self.assertEqual(long["output"], short["output"] * 1.5)

    def test_missing_usage_and_uncached_usage(self):
        self.assertEqual(cost_of_openai_call("gpt-6-luna", None), 0)
        self.assertAlmostEqual(cost_of_openai_call(
            "gpt-6-luna", NS(input_tokens=1_000, output_tokens=100)), .00015)

    def test_azure_foundry_eu_and_us_pricing_short_and_long_context(self):
        short_usage = NS(
            input_tokens=10_000,
            output_tokens=2_000,
            input_tokens_details=NS(cached_tokens=4_000),
        )
        long_usage = NS(
            input_tokens=300_000,
            output_tokens=1_000,
            input_tokens_details=NS(cached_tokens=290_000),
        )

        # EU Data Zone (switzerlandnorth)
        eu_short = {
            "gpt-6.2-astra": 0.15552,
            "gpt-6.2-sol": 0.03888,
            "gpt-6-astra": 0.1968,
            "gpt-6.1-sol": 0.03888,
            "gpt-6-luna": 0.001968,
        }
        eu_long = {
            "gpt-6.2-astra": 0.5424,
            "gpt-6.2-sol": 0.1356,
            "gpt-6-astra": 1.026,
            "gpt-6.1-sol": 0.1356,
            "gpt-6-luna": 0.01026,
        }
        for model, dollars in eu_short.items():
            with self.subTest(table="azure_foundry_eu", kind="short", model=model):
                self.assertAlmostEqual(
                    cost_of_openai_call(model, short_usage, pricing_table="azure_foundry_eu"),
                    dollars,
                )
        for model, dollars in eu_long.items():
            with self.subTest(table="azure_foundry_eu", kind="long", model=model):
                self.assertAlmostEqual(
                    cost_of_openai_call(model, long_usage, pricing_table="azure_foundry_eu"),
                    dollars,
                )
                short_r = get_openai_rates(model, 272_000, pricing_table="azure_foundry_eu")
                long_r = get_openai_rates(model, 272_001, pricing_table="azure_foundry_eu")
                for key in ("input", "cached_input", "cache_write"):
                    self.assertAlmostEqual(long_r[key], short_r[key] * 2)
                if "cache_write_12h" in short_r:
                    self.assertAlmostEqual(long_r["cache_write_12h"], short_r["cache_write_12h"] * 2)
                self.assertAlmostEqual(long_r["output"], short_r["output"] * 1.5)

        # US Data Zone (eastus2)
        us_short = {
            "gpt-6.2-astra": 0.14256,
            "gpt-6.2-sol": 0.03564,
            "gpt-6-astra": 0.1804,
            "gpt-6.1-sol": 0.03564,
            "gpt-6.1-terra": 0.01782,
            "gpt-6-luna": 0.001804,
        }
        us_long = {
            "gpt-6.2-astra": 0.4972,
            "gpt-6.2-sol": 0.1243,
            "gpt-6-astra": 0.9405,
            "gpt-6.1-sol": 0.1243,
            "gpt-6.1-terra": 0.06215,
            "gpt-6-luna": 0.009405,
        }
        for model, dollars in us_short.items():
            with self.subTest(table="azure_foundry_us", kind="short", model=model):
                self.assertAlmostEqual(
                    cost_of_openai_call(model, short_usage, pricing_table="azure_foundry_us"),
                    dollars,
                )
        for model, dollars in us_long.items():
            with self.subTest(table="azure_foundry_us", kind="long", model=model):
                self.assertAlmostEqual(
                    cost_of_openai_call(model, long_usage, pricing_table="azure_foundry_us"),
                    dollars,
                )
                short_r = get_openai_rates(model, 272_000, pricing_table="azure_foundry_us")
                long_r = get_openai_rates(model, 272_001, pricing_table="azure_foundry_us")
                for key in ("input", "cached_input", "cache_write"):
                    self.assertAlmostEqual(long_r[key], short_r[key] * 2)
                if "cache_write_12h" in short_r:
                    self.assertAlmostEqual(long_r["cache_write_12h"], short_r["cache_write_12h"] * 2)
                self.assertAlmostEqual(long_r["output"], short_r["output"] * 1.5)

    def test_active_provider_env_selects_pricing_table_and_fallback(self):
        usage = NS(
            input_tokens=10_000,
            output_tokens=2_000,
            input_tokens_details=NS(cached_tokens=4_000),
        )
        base_env = {
            "LAMBDA_ERP_LLM_PROVIDER": "azure_foundry",
            "AZURE_FOUNDRY_API_KEY": "az-test",
            "AZURE_FOUNDRY_BASE_URL": "https://acct.openai.azure.com/openai/v1",
        }
        with patch.dict("os.environ", {**base_env, "AZURE_FOUNDRY_DATA_ZONE": "eu"}):
            self.assertAlmostEqual(cost_of_openai_call("gpt-6.1-sol", usage), 0.03888)
            # Unknown model falls back to gpt-6.1-sol within the EU table.
            self.assertAlmostEqual(cost_of_openai_call("unknown-deployment", usage), 0.03888)
            self.assertEqual(get_openai_rates("unknown-deployment")["input"], 2.40)

        with patch.dict("os.environ", {**base_env, "AZURE_FOUNDRY_DATA_ZONE": "us"}):
            self.assertAlmostEqual(cost_of_openai_call("gpt-6.1-sol", usage), 0.03564)
            self.assertEqual(get_openai_rates("unknown-deployment")["input"], 2.20)

        with patch.dict("os.environ", {**base_env, "AZURE_FOUNDRY_DATA_ZONE": "global"}):
            self.assertAlmostEqual(cost_of_openai_call("gpt-6.1-sol", usage), 0.0324)
            self.assertEqual(get_openai_rates("unknown-deployment")["input"], 2.00)


class OrchestratorTests(unittest.TestCase):
    def test_step_limit_wrapup_uses_responses_without_tools_and_records_cost(self):
        from api import chat
        create = Mock(return_value=NS(output=[], output_text="No records changed.",
            usage=NS(input_tokens=10_000, output_tokens=2_000,
                     input_tokens_details=NS(cached_tokens=4_000))))
        client = NS(responses=NS(create=create))  # No Chat Completions client.
        messages = [{"role": "system", "content": "Use ERP tools."},
                    {"role": "user", "content": "Find my lead."},
                    {"role": "assistant", "content": "", "tool_calls": [{
                        "id": "lookup", "type": "function", "function": {
                            "name": "list_documents", "arguments": '{"doctype":"lead"}'}}]},
                    {"role": "tool", "tool_call_id": "lookup", "content": "[]"}]
        events = []
        async def event(value):
            events.append(value)
        with patch.dict("os.environ", {"OPENAI_API_KEY": "test-not-used", "ERP_CHAT_API": "chat"}), \
             patch.object(chat, "OpenAI", return_value=client), \
             patch.object(chat.demo_limiter, "settle") as settle:
            asyncio.run(chat.run_thinking_loop(messages, event, max_iterations=0,
                                               user_info={"role": "admin"}))
        request = create.call_args.kwargs
        self.assertEqual(request["model"], "gpt-6.1-sol")
        self.assertEqual(request["tool_choice"], "none")
        self.assertEqual(request["reasoning"], {"effort": "low"})
        self.assertTrue(any(i.get("type") == "function_call_output" for i in request["input"]))
        self.assertEqual(events[-1], {"type": "complete", "content": "No records changed."})
        self.assertAlmostEqual(settle.call_args.kwargs["actual_cost_usd"], .0324)
        self.assertEqual(settle.call_args.kwargs["provider"], "openai")

    def test_step_limit_wrapup_records_azure_foundry_provider_and_eu_cost(self):
        from api import chat
        create = Mock(return_value=NS(output=[], output_text="Done.",
            usage=NS(input_tokens=10_000, output_tokens=2_000,
                     input_tokens_details=NS(cached_tokens=4_000))))
        client = NS(responses=NS(create=create))
        messages = [{"role": "system", "content": "Use ERP tools."},
                    {"role": "user", "content": "Check status."}]
        events = []
        async def event(value):
            events.append(value)
        env = {
            "LAMBDA_ERP_LLM_PROVIDER": "azure_foundry",
            "AZURE_FOUNDRY_API_KEY": "az-test",
            "AZURE_FOUNDRY_BASE_URL": "https://example-foundry.openai.azure.com/openai/v1/",
            "AZURE_FOUNDRY_DATA_ZONE": "eu",
        }
        with patch.dict("os.environ", env), \
             patch.object(chat, "OpenAI", return_value=client), \
             patch.object(chat.demo_limiter, "settle") as settle:
            asyncio.run(chat.run_thinking_loop(messages, event, max_iterations=0,
                                               user_info={"role": "admin"}))
        self.assertEqual(settle.call_args.kwargs["provider"], "azure_foundry")
        self.assertAlmostEqual(settle.call_args.kwargs["actual_cost_usd"], 0.03888)

    def test_sol_responses_tool_roundtrip_and_usage(self):
        from api import chat
        messages = [{"role": "system", "content": "Use ERP tools."},
                    {"role": "user", "content": "List quotations."}]
        tool = {"type": "function", "function": {"name": "list_documents",
                "description": "List ERP documents", "parameters": {
                    "type": "object", "properties": {"doctype": {"type": "string"}},
                    "required": ["doctype"]}}}
        response = NS(output=[NS(type="function_call", call_id="call_test",
                      name="list_documents", arguments='{"doctype":"quotation"}')],
                      usage=NS(input_tokens=10_000, output_tokens=2_000,
                               input_tokens_details=NS(cached_tokens=4_000)))
        create = Mock(return_value=response)
        client = NS(responses=NS(create=create))
        with patch.dict("os.environ", {"ERP_CHAT_API": "chat"}):
            message, usage = chat._orchestrator_turn(client, messages, [tool], 1024)
        request = create.call_args.kwargs
        self.assertEqual(request["model"], "gpt-6.1-sol")
        self.assertEqual(request["reasoning"], {"effort": "low"})
        self.assertEqual(request["tools"][0]["name"], "list_documents")
        self.assertEqual(message.tool_calls[0].function.name, "list_documents")
        self.assertEqual(message.tool_calls[0].id, "call_test")
        self.assertAlmostEqual(cost_of_openai_call(request["model"], usage), .0324)

    def test_chat_completions_compatibility_uses_none(self):
        from api import chat
        create = Mock(return_value=NS(choices=[NS(message=NS(content="ok"))], usage=None))
        client = NS(chat=NS(completions=NS(create=create)))
        with patch.dict("os.environ", {"ERP_CHAT_API": "chat"}), patch.object(chat, "ORCHESTRATOR_MODEL", "gpt-6-luna"):
            chat._orchestrator_turn(client, [{"role": "user", "content": "Hi"}], [], 1024)
        self.assertEqual(create.call_args.kwargs["model"], "gpt-6-luna")
        self.assertEqual(create.call_args.kwargs["reasoning_effort"], "none")

    def test_chat_model_setting_keeps_6_1_models_on_responses(self):
        from api import chat
        create = Mock(return_value=NS(output=[], output_text="ok", usage=None))
        client = NS(responses=NS(create=create))
        with patch.dict("os.environ", {"ERP_CHAT_API": "chat", "LAMBDA_ERP_CHAT_MODEL": "gpt-6.1-terra"}):
            chat._orchestrator_turn(client, [{"role": "user", "content": "Hi"}], [], 1024)
        self.assertEqual(create.call_args.kwargs["model"], "gpt-6.1-terra")
        self.assertEqual(create.call_args.kwargs["reasoning"], {"effort": "low"})
        self.assertNotIn("prompt_cache_key", create.call_args.kwargs)

    def test_orchestrator_forwards_prompt_cache_key_and_preserves_wrapup_tools(self):
        import json
        from api import chat
        calls = []

        def create(**kwargs):
            calls.append(kwargs)
            if len(calls) == 1:
                return NS(
                    output=[NS(type="function_call", call_id="c1", name="get_current_time", arguments="{}")],
                    output_text="",
                    usage=NS(input_tokens=100, output_tokens=20, input_tokens_details=NS(cached_tokens=0)),
                )
            return NS(
                output=[],
                output_text="Wrapped up cleanly.",
                usage=NS(input_tokens=200, output_tokens=30, input_tokens_details=NS(cached_tokens=150)),
            )

        client = NS(responses=NS(create=create))
        events = []

        async def event(payload):
            events.append(payload)

        env = {
            "LAMBDA_ERP_LLM_PROVIDER": "azure_foundry",
            "AZURE_FOUNDRY_API_KEY": "az-test",
            "AZURE_FOUNDRY_BASE_URL": "https://example-foundry.openai.azure.com/openai/v1/",
            "AZURE_FOUNDRY_DATA_ZONE": "eu",
        }
        with patch.dict("os.environ", env), \
             patch.object(chat, "OpenAI", return_value=client), \
             patch.object(chat, "refresh_auth_principal", side_effect=lambda u: u), \
             patch.object(chat.demo_limiter, "settle"):
            asyncio.run(chat.run_thinking_loop(
                [{"role": "system", "content": "Sys"}, {"role": "user", "content": "Check"}],
                event,
                session_id="sess-cache-1",
                max_iterations=1,
                user_info={"name": "u1", "role": "admin"},
            ))

        self.assertEqual(len(calls), 2)
        self.assertEqual(calls[0]["prompt_cache_key"], "lambda-erp:sess-cache-1")
        self.assertEqual(calls[1]["prompt_cache_key"], "lambda-erp:sess-cache-1")
        self.assertEqual(calls[1]["tool_choice"], "none")
        # Wrap-up must send the exact same tool schemas (with step_label) to preserve prefix cache.
        self.assertEqual(json.dumps(calls[0]["tools"], sort_keys=True), json.dumps(calls[1]["tools"], sort_keys=True))
        provider_events = [e for e in events if e.get("type") == "llm_provider"]
        self.assertTrue(provider_events)
        self.assertEqual(provider_events[0]["provider"], "azure_foundry")

    def test_chat_tool_result_bounds_to_valid_json_without_midstring_slice(self):
        import json
        from api import chat
        big_rows = [{"id": i, "text": "x" * 350} for i in range(250)]  # ~95k chars, > 50k chat budget
        replies = iter([
            (NS(content="", tool_calls=[NS(id="c1", function=NS(name="get_current_time", arguments="{}"))]), None),
            (NS(content="Done", tool_calls=[]), None),
        ])
        messages = [{"role": "user", "content": "Fetch"}]
        env = {"OPENAI_API_KEY": "test-key"}
        with patch.dict("os.environ", env, clear=False), \
             patch.object(chat, "OpenAI", return_value=NS()), \
             patch.object(chat, "_orchestrator_turn", side_effect=lambda *a, **k: next(replies)), \
             patch.object(chat, "refresh_auth_principal", side_effect=lambda u: u), \
             patch.dict(chat.TOOL_HANDLERS, {"get_current_time": lambda _args: big_rows}), \
             patch.object(chat.demo_limiter, "settle"):
            os_prev = __import__("os").environ.pop("LAMBDA_ERP_TOOL_RESULT_MAX_CHARS", None)
            try:
                asyncio.run(chat.run_thinking_loop(
                    messages, lambda _e: asyncio.sleep(0), max_iterations=2, user_info={"role": "admin"},
                ))
            finally:
                if os_prev is not None:
                    __import__("os").environ["LAMBDA_ERP_TOOL_RESULT_MAX_CHARS"] = os_prev
        tool_msg = next(m for m in messages if m["role"] == "tool")
        self.assertLessEqual(len(tool_msg["content"]), 50_000)
        parsed = json.loads(tool_msg["content"])
        self.assertTrue(parsed["truncated"])
        self.assertEqual(parsed["total"], 250)

    def test_text_attachment_truncates_at_limit(self):
        from api.attachments import TEXT_ATTACHMENT_LIMIT, build_multimodal_content
        big = ("a,b,c\n" * 20_000).encode("utf-8")
        part = build_multimodal_content({
            "id": "t1", "filename": "huge.csv", "mime_type": "text/csv", "data": big,
        })
        self.assertEqual(part["type"], "text")
        self.assertIn("truncated", part["text"])
        self.assertLess(len(part["text"]), TEXT_ATTACHMENT_LIMIT + 200)


class TitleTests(unittest.TestCase):
    def _run(self, create, env=None):
        from api import chat
        client = NS(responses=NS(create=create))
        with patch.dict("os.environ", {"OPENAI_API_KEY": "test-not-used", **(env or {})}), \
             patch.object(chat, "OpenAI", return_value=client), \
             patch.object(chat, "update_session_title") as update, \
             self.assertLogs("chat", "WARNING") if create.side_effect else nullcontext():
            asyncio.run(chat.generate_title("s1", "Show open invoices", "Here are 3 open invoices."))
        return update

    def test_title_uses_luna_through_responses(self):
        create = Mock(return_value=NS(output_text=' "Open invoices overview" ',
            usage=NS(input_tokens=80, output_tokens=40)))
        update = self._run(create)
        update.assert_called_once_with("s1", "Open invoices overview", generated=True)
        self.assertEqual(create.call_args.kwargs["model"], "gpt-6-luna")
        self.assertEqual(create.call_args.kwargs["reasoning"], {"effort": "low"})

    def test_title_model_is_configurable(self):
        create = Mock(return_value=NS(output_text="Invoices", usage=None))
        self._run(create, {"LAMBDA_ERP_TITLE_MODEL": "gpt-6.1-terra"})
        self.assertEqual(create.call_args.kwargs["model"], "gpt-6.1-terra")

    def test_failed_title_call_is_logged_not_silent(self):
        # A retired model (gpt-4.1-nano) failed every call without a trace.
        update = self._run(Mock(side_effect=RuntimeError("model_not_found")))
        update.assert_not_called()


if __name__ == "__main__":
    unittest.main()
