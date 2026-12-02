"""Pricing data for external LLM APIs the chat orchestrator uses.

Mirrors the shape of `lambda-web/backend/providers.py`. Lists the OpenAI
Standard/Global rates as well as verified Azure AI Foundry EU and US Data Zone
rates (USD per 1M tokens); see docs/llm-pricing.md for sources and billing scope.

Consumers import `cost_of_openai_call` to turn an SDK `response.usage` object
into a USD amount. Both Chat Completions and Responses usage shapes are
accepted because the orchestrator and report specialist use different calls.
"""

from __future__ import annotations

from typing import Any, Optional


# ---------------------------------------------------------------------------
# Pricing dicts (USD per 1M tokens)
# ---------------------------------------------------------------------------

OPENAI_PRICING: dict[str, dict[str, Any]] = {
    "gpt-6.2-astra": {
        "tiered": True,
        "tiers": [
            {"max_input_tokens": 272_000, "input": 8.00, "cached_input": 0.40, "cache_write": 10.00, "cache_write_12h": 20.00, "output": 40.00},
            {"max_input_tokens": None,    "input": 16.00, "cached_input": 0.80, "cache_write": 20.00, "cache_write_12h": 40.00, "output": 60.00},
        ],
    },
    "gpt-6.2-sol": {
        "tiered": True,
        "tiers": [
            {"max_input_tokens": 272_000, "input": 2.00, "cached_input": 0.10, "cache_write": 2.50, "cache_write_12h": 5.00, "output": 10.00},
            {"max_input_tokens": None,    "input": 4.00, "cached_input": 0.20, "cache_write": 5.00, "cache_write_12h": 10.00, "output": 15.00},
        ],
    },
    # The models available to us, Standard tier, verified 2026-10-30 (the
    # GPT-6.2 models 2026-11-18, all rechecked 2026-11-24,
    # developers.openai.com/api/docs/pricing; there is no GPT-6.1 Astra). Above
    # 272K input tokens the higher rates apply to the entire request
    # (including cache hits). cache_write is the 30-minute retention rate,
    # cache_write_12h the 12-hour one.
    "gpt-6-astra": {
        "tiered": True,
        "tiers": [
            {"max_input_tokens": 272_000, "input": 10.00, "cached_input": 1.00, "cache_write": 12.50, "cache_write_12h": 25.00, "output": 50.00},
            {"max_input_tokens": None,    "input": 20.00, "cached_input": 2.00, "cache_write": 25.00, "cache_write_12h": 50.00, "output": 75.00},
        ],
    },
    "gpt-6.1-sol": {
        "tiered": True,
        "tiers": [
            {"max_input_tokens": 272_000, "input": 2.00, "cached_input": 0.10, "cache_write": 2.50, "cache_write_12h": 5.00, "output": 10.00},
            {"max_input_tokens": None,    "input": 4.00, "cached_input": 0.20, "cache_write": 5.00, "cache_write_12h": 10.00, "output": 15.00},
        ],
    },
    "gpt-6.1-terra": {
        "tiered": True,
        "tiers": [
            {"max_input_tokens": 272_000, "input": 1.00, "cached_input": 0.05, "cache_write": 1.25, "cache_write_12h": 2.50, "output": 5.00},
            {"max_input_tokens": None,    "input": 2.00, "cached_input": 0.10, "cache_write": 2.50, "cache_write_12h": 5.00, "output": 7.50},
        ],
    },
    "gpt-6-luna": {
        "tiered": True,
        "tiers": [
            {"max_input_tokens": 272_000, "input": 0.10, "cached_input": 0.01, "cache_write": 0.125, "cache_write_12h": 0.25, "output": 0.50},
            {"max_input_tokens": None,    "input": 0.20, "cached_input": 0.02, "cache_write": 0.25, "cache_write_12h": 0.50, "output": 0.75},
        ],
    },
}

# Verified live from Azure Retail Prices API
# (https://prices.azure.com/api/retail/prices, serviceName eq 'Foundry Models',
# productName eq 'Azure OpenAI GPT6', Std DZ) on 2026-12-02.
# EU Data Zone (switzerlandnorth):
AZURE_FOUNDRY_EU_PRICING: dict[str, dict[str, Any]] = {
    "gpt-6.2-astra": {
        "tiered": True,
        "tiers": [
            {"max_input_tokens": 272_000, "input": 9.60, "cached_input": 0.48, "cache_write": 12.00, "cache_write_12h": 24.00, "output": 48.00},
            {"max_input_tokens": None,    "input": 19.20, "cached_input": 0.96, "cache_write": 24.00, "cache_write_12h": 48.00, "output": 72.00},
        ],
    },
    "gpt-6.2-sol": {
        "tiered": True,
        "tiers": [
            {"max_input_tokens": 272_000, "input": 2.40, "cached_input": 0.12, "cache_write": 3.00, "cache_write_12h": 6.00, "output": 12.00},
            {"max_input_tokens": None,    "input": 4.80, "cached_input": 0.24, "cache_write": 6.00, "cache_write_12h": 12.00, "output": 18.00},
        ],
    },
    "gpt-6-astra": {
        "tiered": True,
        "tiers": [
            {"max_input_tokens": 272_000, "input": 12.00, "cached_input": 1.20, "cache_write": 15.00, "output": 60.00},
            {"max_input_tokens": None,    "input": 24.00, "cached_input": 2.40, "cache_write": 30.00, "output": 90.00},
        ],
    },
    "gpt-6.1-sol": {
        "tiered": True,
        "tiers": [
            {"max_input_tokens": 272_000, "input": 2.40, "cached_input": 0.12, "cache_write": 3.00, "output": 12.00},
            {"max_input_tokens": None,    "input": 4.80, "cached_input": 0.24, "cache_write": 6.00, "output": 18.00},
        ],
    },
    "gpt-6-luna": {
        "tiered": True,
        "tiers": [
            {"max_input_tokens": 272_000, "input": 0.12, "cached_input": 0.012, "cache_write": 0.15, "output": 0.60},
            {"max_input_tokens": None,    "input": 0.24, "cached_input": 0.024, "cache_write": 0.30, "output": 0.90},
        ],
    },
}

# US Data Zone (eastus2), verified 2026-12-02:
AZURE_FOUNDRY_US_PRICING: dict[str, dict[str, Any]] = {
    "gpt-6.2-astra": {
        "tiered": True,
        "tiers": [
            {"max_input_tokens": 272_000, "input": 8.80, "cached_input": 0.44, "cache_write": 11.00, "cache_write_12h": 22.00, "output": 44.00},
            {"max_input_tokens": None,    "input": 17.60, "cached_input": 0.88, "cache_write": 22.00, "cache_write_12h": 44.00, "output": 66.00},
        ],
    },
    "gpt-6.2-sol": {
        "tiered": True,
        "tiers": [
            {"max_input_tokens": 272_000, "input": 2.20, "cached_input": 0.11, "cache_write": 2.75, "cache_write_12h": 5.50, "output": 11.00},
            {"max_input_tokens": None,    "input": 4.40, "cached_input": 0.22, "cache_write": 5.50, "cache_write_12h": 11.00, "output": 16.50},
        ],
    },
    "gpt-6-astra": {
        "tiered": True,
        "tiers": [
            {"max_input_tokens": 272_000, "input": 11.00, "cached_input": 1.10, "cache_write": 13.75, "output": 55.00},
            {"max_input_tokens": None,    "input": 22.00, "cached_input": 2.20, "cache_write": 27.50, "output": 82.50},
        ],
    },
    "gpt-6.1-sol": {
        "tiered": True,
        "tiers": [
            {"max_input_tokens": 272_000, "input": 2.20, "cached_input": 0.11, "cache_write": 2.75, "output": 11.00},
            {"max_input_tokens": None,    "input": 4.40, "cached_input": 0.22, "cache_write": 5.50, "output": 16.50},
        ],
    },
    "gpt-6.1-terra": {
        "tiered": True,
        "tiers": [
            {"max_input_tokens": 272_000, "input": 1.10, "cached_input": 0.055, "cache_write": 1.375, "output": 5.50},
            {"max_input_tokens": None,    "input": 2.20, "cached_input": 0.11, "cache_write": 2.75, "output": 8.25},
        ],
    },
    "gpt-6-luna": {
        "tiered": True,
        "tiers": [
            {"max_input_tokens": 272_000, "input": 0.11, "cached_input": 0.011, "cache_write": 0.1375, "output": 0.55},
            {"max_input_tokens": None,    "input": 0.22, "cached_input": 0.022, "cache_write": 0.275, "output": 0.825},
        ],
    },
}

PRICING_TABLES: dict[str, dict[str, dict[str, Any]]] = {
    "openai": OPENAI_PRICING,
    "azure_foundry_eu": AZURE_FOUNDRY_EU_PRICING,
    "azure_foundry_us": AZURE_FOUNDRY_US_PRICING,
}

# Speech-to-text, priced per minute of audio (not per token).
TRANSCRIBE_PRICING: dict[str, dict[str, float]] = {
    "gpt-transcribe":         {"per_minute": 0.0045},
    "gpt-4o-transcribe":      {"per_minute": 0.006},
    "gpt-4o-mini-transcribe": {"per_minute": 0.003},
    "whisper-1":              {"per_minute": 0.006},
}


# ---------------------------------------------------------------------------
# Rate lookup — unknown model IDs are estimated at the gpt-6.1-sol rates
# within the selected pricing table. Register a model explicitly before using
# it; this fallback is not a price cap.
# ---------------------------------------------------------------------------

def _resolve_pricing_table(pricing_table: Optional[str]) -> dict[str, dict[str, Any]]:
    if pricing_table is None:
        from api.llm_provider import llm_settings
        try:
            pricing_table = llm_settings().pricing_table
        except RuntimeError:
            pricing_table = "openai"
    return PRICING_TABLES.get(pricing_table, OPENAI_PRICING)


def get_openai_rates(
    model: str,
    input_tokens: int = 0,
    *,
    pricing_table: Optional[str] = None,
) -> dict[str, float]:
    table = _resolve_pricing_table(pricing_table)
    entry = table.get(model)
    if entry is None:
        entry = table["gpt-6.1-sol"]
    if entry.get("tiered"):
        for tier in entry["tiers"]:
            cap = tier.get("max_input_tokens")
            if cap is None or input_tokens <= cap:
                return tier
        return entry["tiers"][-1]
    return entry


# ---------------------------------------------------------------------------
# Cost calculators. `usage` is the SDK's raw usage object; we accept None
# and degrade to 0 so callers don't need to pre-check.
# ---------------------------------------------------------------------------

def cost_of_openai_call(
    model: str,
    usage: Optional[Any],
    *,
    pricing_table: Optional[str] = None,
) -> float:
    """USD cost of one OpenAI-compatible Chat Completions or Responses API call.

    Understands either endpoint's cached-token breakdown so cache hits are
    billed at the discounted rate. Uses the active provider's pricing table
    when ``pricing_table`` is not passed."""
    if usage is None:
        return 0.0
    prompt_tokens = int(
        getattr(usage, "prompt_tokens", 0)
        or getattr(usage, "input_tokens", 0)
        or 0
    )
    completion_tokens = int(
        getattr(usage, "completion_tokens", 0)
        or getattr(usage, "output_tokens", 0)
        or 0
    )

    cached = 0
    details = (
        getattr(usage, "prompt_tokens_details", None)
        or getattr(usage, "input_tokens_details", None)
    )
    if details is not None:
        cached = int(getattr(details, "cached_tokens", 0) or 0)

    rates = get_openai_rates(model, input_tokens=prompt_tokens, pricing_table=pricing_table)
    uncached = max(prompt_tokens - cached, 0)
    cached_rate = rates.get("cached_input", rates["input"])
    total = (
        uncached * rates["input"]
        + cached * cached_rate
        + completion_tokens * rates["output"]
    )
    return total / 1_000_000


def cost_of_transcription(model: str, audio_seconds: float) -> float:
    """USD cost of one speech-to-text call, billed per minute of audio.

    Unknown models fall back to the most expensive STT rate so we never
    under-count. `audio_seconds` is the (estimated) audio duration."""
    rates = TRANSCRIBE_PRICING.get(model)
    if rates is None:
        rates = max(TRANSCRIBE_PRICING.values(), key=lambda r: r["per_minute"])
    return max(float(audio_seconds or 0.0), 0.0) / 60.0 * rates["per_minute"]
