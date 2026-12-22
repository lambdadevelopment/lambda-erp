# LLM models and pricing

Verified on **2026-10-30**, the GPT-6.2 models on **2026-11-18**, all rechecked on
**2026-11-24** (there is no GPT-6.1 Astra). The table lists the OpenAI models
available to us. The ERP chat and report specialist both use `gpt-6.1-sol`
(core 1.4.26 to 1.4.30: `gpt-6.2-sol`) with the
Responses API (override with `LAMBDA_ERP_CHAT_MODEL` and
`LAMBDA_ERP_REPORT_MODEL`; GPT-6.1 and 6.2 models always use Responses). Chat uses
reasoning effort `low`; the report specialist uses `medium`. Since core 1.3.2, chat titles use `gpt-6-luna` (effort `low`,
override with `LAMBDA_ERP_TITLE_MODEL`); the previous `gpt-4.1-nano` was retired
by OpenAI. Chat voice recordings use `gpt-transcribe`.

Structured [plugin extraction](chat-plugins.md#read-a-document-once) uses
the configured chat model and the same provider pricing and usage accounting.
One extraction requests one model response. Schema validation failures after
a response still consume tokens.

## Standard text pricing

USD per **1 million tokens**, for requests with at most **272,000 input tokens**.
These rates are registered in `api/providers.py` and used for new cost estimates.

| Model | Input | Cached input | Cache write (30 min) | Cache write (12 h) | Output |
| --- | ---: | ---: | ---: | ---: | ---: |
| GPT-6.2 Astra | 8.00 | 0.40 | 10.00 | 20.00 | 40.00 |
| GPT-6.2 Sol | 2.00 | 0.10 | 2.50 | 5.00 | 10.00 |
| GPT-6 Astra | 10.00 | 1.00 | 12.50 | 25.00 | 50.00 |
| GPT-6.1 Sol | 2.00 | 0.10 | 2.50 | 5.00 | 10.00 |
| GPT-6.1 Terra | 1.00 | 0.05 | 1.25 | 2.50 | 5.00 |
| GPT-6 Luna | 0.10 | 0.01 | 0.125 | 0.25 | 0.50 |

Above 272,000 input tokens, the **whole request** uses these rates:

| Model | Input | Cached input | Cache write (30 min) | Cache write (12 h) | Output |
| --- | ---: | ---: | ---: | ---: | ---: |
| GPT-6.2 Astra | 16.00 | 0.80 | 20.00 | 40.00 | 60.00 |
| GPT-6.2 Sol | 4.00 | 0.20 | 5.00 | 10.00 | 15.00 |
| GPT-6 Astra | 20.00 | 2.00 | 25.00 | 50.00 | 75.00 |
| GPT-6.1 Sol | 4.00 | 0.20 | 5.00 | 10.00 | 15.00 |
| GPT-6.1 Terra | 2.00 | 0.10 | 2.50 | 5.00 | 7.50 |
| GPT-6 Luna | 0.20 | 0.02 | 0.25 | 0.50 | 0.75 |

Unregistered model IDs are estimated at the GPT-6.1 Sol rates within the active pricing table.

## Providers and Azure AI Foundry Data Zone pricing

`LAMBDA_ERP_LLM_PROVIDER` selects where model calls go (`api/llm_provider.py`):

- **`openai`** *(default)* — OpenAI directly with `OPENAI_API_KEY` (honors `OPENAI_BASE_URL`). Uses the `openai` (Standard / Global) table above.
- **`lambda`** — Lambda's model gateway (`LAMBDA_LLM_API_KEY`, `LAMBDA_LLM_BASE_URL`). Uses the `openai` table above.
- **`azure_foundry`** — Customer-owned Azure AI Foundry (AIServices) account via its OpenAI-compatible v1 endpoint (`https://<account>.openai.azure.com/openai/v1/`):
  - `AZURE_FOUNDRY_API_KEY` (required)
  - `AZURE_FOUNDRY_BASE_URL` (required; trailing `/` stripped)
  - `AZURE_FOUNDRY_DATA_ZONE` — `global` (default, uses `openai`), `eu` (uses `azure_foundry_eu`), or `us` (uses `azure_foundry_us`). Unknown values raise `RuntimeError`.

Because the same Azure Foundry v1 endpoint URL can serve Global Standard or Data Zone deployments, `AZURE_FOUNDRY_DATA_ZONE` tells `api/providers.py` which explicit verified price table to use.

Verified live from the Azure Retail Prices API (`https://prices.azure.com/api/retail/prices`, `serviceName eq 'Foundry Models'`, `productName eq 'Azure OpenAI GPT6'`, `Std DZ`) on **2026-12-02** (USD per **1 million tokens**):

### EU Data Zone (`azure_foundry_eu`, e.g. `switzerlandnorth`)

Requests with at most **272,000 input tokens**:

| Model | Input | Cached input | Cache write (30 min) | Cache write (12 h) | Output |
| --- | ---: | ---: | ---: | ---: | ---: |
| GPT-6.2 Astra | 9.60 | 0.48 | 12.00 | 24.00 | 48.00 |
| GPT-6.2 Sol | 2.40 | 0.12 | 3.00 | 6.00 | 12.00 |
| GPT-6 Astra | 12.00 | 1.20 | 15.00 | — | 60.00 |
| GPT-6.1 Sol | 2.40 | 0.12 | 3.00 | — | 12.00 |
| GPT-6 Luna | 0.12 | 0.012 | 0.15 | — | 0.60 |

Above 272,000 input tokens (whole request):

| Model | Input | Cached input | Cache write (30 min) | Cache write (12 h) | Output |
| --- | ---: | ---: | ---: | ---: | ---: |
| GPT-6.2 Astra | 19.20 | 0.96 | 24.00 | 48.00 | 72.00 |
| GPT-6.2 Sol | 4.80 | 0.24 | 6.00 | 12.00 | 18.00 |
| GPT-6 Astra | 24.00 | 2.40 | 30.00 | — | 90.00 |
| GPT-6.1 Sol | 4.80 | 0.24 | 6.00 | — | 18.00 |
| GPT-6 Luna | 0.24 | 0.024 | 0.30 | — | 0.90 |

### US Data Zone (`azure_foundry_us`, e.g. `eastus2`)

Requests with at most **272,000 input tokens**:

| Model | Input | Cached input | Cache write (30 min) | Cache write (12 h) | Output |
| --- | ---: | ---: | ---: | ---: | ---: |
| GPT-6.2 Astra | 8.80 | 0.44 | 11.00 | 22.00 | 44.00 |
| GPT-6.2 Sol | 2.20 | 0.11 | 2.75 | 5.50 | 11.00 |
| GPT-6 Astra | 11.00 | 1.10 | 13.75 | — | 55.00 |
| GPT-6.1 Sol | 2.20 | 0.11 | 2.75 | — | 11.00 |
| GPT-6.1 Terra | 1.10 | 0.055 | 1.375 | — | 5.50 |
| GPT-6 Luna | 0.11 | 0.011 | 0.1375 | — | 0.55 |

Above 272,000 input tokens (whole request):

| Model | Input | Cached input | Cache write (30 min) | Cache write (12 h) | Output |
| --- | ---: | ---: | ---: | ---: | ---: |
| GPT-6.2 Astra | 17.60 | 0.88 | 22.00 | 44.00 | 66.00 |
| GPT-6.2 Sol | 4.40 | 0.22 | 5.50 | 11.00 | 16.50 |
| GPT-6 Astra | 22.00 | 2.20 | 27.50 | — | 82.50 |
| GPT-6.1 Sol | 4.40 | 0.22 | 5.50 | — | 16.50 |
| GPT-6.1 Terra | 2.20 | 0.11 | 2.75 | — | 8.25 |
| GPT-6 Luna | 0.22 | 0.022 | 0.275 | — | 0.825 |

## Transcription pricing

| Model | USD per audio minute |
| --- | ---: |
| gpt-transcribe | 0.0045 |
| gpt-4o-transcribe | 0.006 |

For each successful recording, Core uses the duration returned by OpenAI or measures
the uploaded audio. It estimates from file size only if both are unavailable.
[OpenAI GPT Transcribe pricing](https://developers.openai.com/api/docs/models/gpt-transcribe)

## Accounting scope

The calculator accepts Chat Completions and Responses usage: total input,
cached input, and total output (including reasoning tokens). Cache-write rates
are recorded as reference data; the existing calculator does not account for
separately billed cache-write usage. For `azure_foundry`, `AZURE_FOUNDRY_DATA_ZONE`
selects the corresponding Global / EU / US table explicitly; other processing-tier
premiums (e.g. Priority) are not modelled. These are estimates, not a replacement
for the provider invoice.
See [OpenAI pricing](https://developers.openai.com/api/docs/pricing) for other tiers.

Core 1.3.2 removed models that are no longer available to us (GPT-6 Sol,
GPT-5.6 Terra, GPT-5.x, GPT-4.x). Price changes apply to new calculations only;
previously stored costs are not rewritten.

GPT-6.1 Sol is selected for both the main chat and report generation (its
rates equal GPT-6.2 Sol's, so costs per token do not change). Keep the
Responses API for GPT-6.1 and 6.2 Sol: they do not support tool calling
through Chat Completions or reasoning effort `none`.

## Model selection

Core 1.1.7 introduced Luna for the main chat. A production CRM interaction
showed an unsupported attribution of a person from a previous lead to another
company. Core **1.1.8** switches the chat to Sol 6.1 and adds explicit fact-grounding
rules; chat effort remains `low`, matching the earlier Terra default. The report
specialist increases from `low` to `medium`. This is a
workload-specific reliability decision, not a general comparison of model quality.
See the [release notes](../CHANGELOG.md#118---2026-10-01).

At equal token counts, Sol 6.1 costs more than Luna (20× uncached input/output,
10× cached input), but less than the previous Terra default for cached input
and output. Actual run costs also depend on reasoning/output tokens and tool turns.
