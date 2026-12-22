# Working in this repo

`lambda-erp` is a **public open-source repository**.

- Never include real customer names, customer domains/URLs, or customer-specific
  project identifiers in code, comments, docstrings, tests, docs, changelogs, or
  commit messages. Always use generic placeholders (e.g. `Example AG`,
  `example-foundry.openai.azure.com`).
- For model requests, read [chat plugins](docs/chat-plugins.md). Use
  `api.llm.extract`, `register_chat_profile` and the action's `llm_result`
  hook in deployments. Keep private orchestrator functions inside the core.
- See `CLAUDE.md` and `docs/agents/` for accounting, stock, lifecycle, and
  testing conventions before making changes.
