"""Where the ERP's model calls go (api/llm_provider.py).

    python -m tests.test_llm_provider
"""

import os
from contextlib import contextmanager
from unittest.mock import patch

import httpx

from api.llm_provider import (
    DEFAULT_LAMBDA_BASE_URL, ERP_USER_HEADER, client_kwargs, llm_configured, llm_settings, not_configured_message,
)

T = httpx.Timeout(5.0)
_VARS = (
    "LAMBDA_ERP_LLM_PROVIDER",
    "LAMBDA_LLM_API_KEY",
    "LAMBDA_LLM_BASE_URL",
    "OPENAI_API_KEY",
    "AZURE_FOUNDRY_API_KEY",
    "AZURE_FOUNDRY_BASE_URL",
    "AZURE_FOUNDRY_DATA_ZONE",
)


@contextmanager
def env(**values):
    clean = {k: v for k, v in os.environ.items() if k not in _VARS}
    with patch.dict(os.environ, {**clean, **values}, clear=True):
        yield


def check_llm_provider():
    # OpenAI is the default: no base URL of ours, no ERP user header.
    with env(OPENAI_API_KEY="sk-abc"):
        kwargs = client_kwargs(T, erp_user="anna")
        assert kwargs["api_key"] == "sk-abc"
        assert "base_url" not in kwargs and "default_headers" not in kwargs
        settings = llm_settings()
        assert settings.provider == "openai" and settings.pricing_table == "openai" and llm_configured()

    # Lambda: its own key and gateway; names the ERP user.
    with env(LAMBDA_ERP_LLM_PROVIDER="lambda", LAMBDA_LLM_API_KEY="lambda_xyz", OPENAI_API_KEY="sk-not-used"):
        kwargs = client_kwargs(T, erp_user="anna")
        assert kwargs["api_key"] == "lambda_xyz"
        assert kwargs["base_url"] == DEFAULT_LAMBDA_BASE_URL
        assert kwargs["default_headers"] == {ERP_USER_HEADER: "anna"}
        assert "default_headers" not in client_kwargs(T)  # no user, no header
        assert llm_settings().pricing_table == "openai"
    with env(LAMBDA_ERP_LLM_PROVIDER="Lambda", LAMBDA_LLM_API_KEY="k",
             LAMBDA_LLM_BASE_URL="https://platform.lambdadev.dev/v1/llm/openai/"):
        assert client_kwargs(T)["base_url"] == "https://platform.lambdadev.dev/v1/llm/openai"

    # Azure AI Foundry: customer v1 endpoint, trailing slash stripped, explicit data zone.
    for zone_env, expected_table in [
        ({}, "openai"),
        ({"AZURE_FOUNDRY_DATA_ZONE": "global"}, "openai"),
        ({"AZURE_FOUNDRY_DATA_ZONE": "EU"}, "azure_foundry_eu"),
        ({"AZURE_FOUNDRY_DATA_ZONE": "us"}, "azure_foundry_us"),
    ]:
        with env(
            LAMBDA_ERP_LLM_PROVIDER="azure_foundry",
            AZURE_FOUNDRY_API_KEY="az-secret",
            AZURE_FOUNDRY_BASE_URL="https://example-foundry.openai.azure.com/openai/v1/",
            OPENAI_API_KEY="sk-not-used",
            **zone_env,
        ):
            settings = llm_settings()
            assert settings.provider == "azure_foundry"
            assert settings.pricing_table == expected_table
            assert llm_configured()
            kwargs = client_kwargs(T, erp_user="anna")
            assert kwargs["api_key"] == "az-secret"
            assert kwargs["base_url"] == "https://example-foundry.openai.azure.com/openai/v1"
            assert "default_headers" not in kwargs

    # Missing base URL on azure_foundry rejects client construction.
    with env(LAMBDA_ERP_LLM_PROVIDER="azure_foundry", AZURE_FOUNDRY_API_KEY="az-secret"):
        assert not llm_configured()
        assert not_configured_message() == "AZURE_FOUNDRY_BASE_URL is not configured"
        try:
            client_kwargs(T)
            raise AssertionError("expected RuntimeError when AZURE_FOUNDRY_BASE_URL is missing")
        except RuntimeError as exc:
            assert "AZURE_FOUNDRY_BASE_URL" in str(exc)

    # Not configured / invalid values: the message names what is wrong.
    for values, message in [
        ({}, "OPENAI_API_KEY is not configured"),
        ({"OPENAI_API_KEY": "sk-your-key-here"}, "OPENAI_API_KEY is not configured"),
        ({"LAMBDA_ERP_LLM_PROVIDER": "lambda", "OPENAI_API_KEY": "sk-abc"}, "LAMBDA_LLM_API_KEY is not configured"),
        (
            {"LAMBDA_ERP_LLM_PROVIDER": "azure_foundry", "AZURE_FOUNDRY_BASE_URL": "https://x.openai.azure.com/openai/v1"},
            "AZURE_FOUNDRY_API_KEY is not configured",
        ),
        (
            {"LAMBDA_ERP_LLM_PROVIDER": "azure_foundry", "AZURE_FOUNDRY_API_KEY": "k"},
            "AZURE_FOUNDRY_BASE_URL is not configured",
        ),
        (
            {
                "LAMBDA_ERP_LLM_PROVIDER": "azure_foundry",
                "AZURE_FOUNDRY_API_KEY": "k",
                "AZURE_FOUNDRY_BASE_URL": "https://x.openai.azure.com/openai/v1",
                "AZURE_FOUNDRY_DATA_ZONE": "ch",
            },
            "AZURE_FOUNDRY_DATA_ZONE='ch': use 'global', 'eu', or 'us'",
        ),
        (
            {"LAMBDA_ERP_LLM_PROVIDER": "anthropic"},
            "LAMBDA_ERP_LLM_PROVIDER='anthropic': use 'openai', 'lambda', or 'azure_foundry'",
        ),
    ]:
        with env(**values):
            assert not llm_configured(), values
            assert not_configured_message() == message, (values, not_configured_message())

    print("PASS: LLM provider settings (openai default, lambda gateway, azure_foundry data zones, missing-key messages)")


if __name__ == "__main__":
    check_llm_provider()
