# Extending ERP chat in a deployment

Choose the smallest interface that fits the work. Register deployment actions
and profiles at startup in the module named by `LAMBDA_ERP_PLUGINS`. Call
extraction from an authenticated backend handler. These are Python interfaces
for trusted plugins. They add no public HTTP routes.

| Need | Public interface | Where it runs |
| --- | --- | --- |
| Read a form into typed fields | `await api.llm.extract(...)` | One model call without an ERP action loop |
| Narrow the tools and instructions for a conversation turn | `api.services.register_chat_profile(...)` | WebSocket and Chat API turns selected by the matcher |
| Give chat a shorter view of an action result | `api.services.register_action(..., llm_result=...)` | Successful calls to that action in ERP chat |
| Describe a new document and how to open it | [`register_chat_doctype`](core-extension-architecture.md#make-a-doctype-chat-manageable) | General chat and profiles requesting custom records |

## Read a document once

Use this when the next step is deterministic. For example, an operator
uploads a packing slip, the model reads the reference and quantities, and
the application compares them with an existing receipt.

```python
from pydantic import BaseModel, ConfigDict, Field
from api import llm
from api.attachments import build_multimodal_content


class Slip(BaseModel):
    model_config = ConfigDict(extra="forbid")
    reference: str
    quantity: int | None = Field(default=None, ge=0)
    questions: list[str]


async def read_slip(pdf_bytes, user):
    # The caller has checked this user's access to the source file.
    part = build_multimodal_content({
        "mime_type": "application/pdf", "filename": "slip.pdf", "data": pdf_bytes,
    })
    return await llm.extract(
        task="read_slip",
        instructions="Preserve leading zeros. Ask about ambiguous quantities.",
        attachments=[part], output_schema=Slip, user=user,
    )
```

- Pass the authenticated principal from the request and a nonempty list of
  inline content parts. Text uses `{"type": "text", "text": "..."}`. PDFs
  and images use inline data URLs. Authorize the source before reading it.
  Remote URLs and provider file IDs are outside this interface.
- The return value is an instance of the supplied Pydantic object model.
  The model sees only the instructions, supplied parts and one output schema.
  There is no session history, action registry or tool execution. The optional
  `task` name defaults to `return_result`. A name matching an ERP action cannot
  invoke that action.
- The core refreshes the principal and uses the configured chat model, provider,
  [usage accounting](llm-pricing.md) and demo limits. Pass `client_ip` for demo
  traffic. The output budget defaults to 4,096 tokens. The demo cap still applies.
  There is no automatic retry. A malformed model answer still counts as usage.
- Catch `llm.ExtractionError` for provider, budget and invalid-output failures.
  Missing access raises `PermissionDenied`. Invalid arguments raise `ValueError`.
  Treat a validated reading as a proposal. Verify permissions, source revision,
  business rules and operator consent again before writing. Keep model calls
  outside database transactions and row locks.

## Give a task its own chat profile

```python
from api.services import register_chat_profile


def register():
    register_chat_profile(
        "item_lookup",
        matches=lambda turn: turn.channel == "web" and turn.text.split()[:1] == ["/item"],
        tools=["search_masters", "get_master_fields"],
        required_tool="search_masters",
        context=["company", "units"],
        instructions="Find the requested item. Show its key, label and stock unit.",
    )
```

The matcher receives a frozen `api.chat_profiles.ChatRequest`. Its fields are
`text` (current operator message), `channel` (`web` or `api`) and
`has_attachments` (the current request loaded authorized attachments).
It receives no filenames, file content, prior messages or model-generated
instructions. Treat the text as untrusted input. Never infer authorization
from a match.

The core selects once per turn, including subsequent model calls and the
step-limit summary. A new user message triggers fresh selection. Use pure
synchronous matchers with disjoint criteria. Overlapping matches raise an
error. A profile with a `required_tool` is eligible only when the caller's
role permits that tool. An unmatched request uses general chat.

The model receives the intersection of the profile's list and the caller's
available native chat tools. The dispatcher checks the list and live permissions
again before execution. Existing action and document authorization still applies.
Profiles leave the REST action and MCP registries unchanged.

The core always includes the current user, role, date, channel-specific link
rules and guidance on truthful results. The optional `context` collection
selects additional sections. Its default is empty.

| Name | Adds |
| --- | --- |
| `company` | Workspace company information |
| `units` | Units of measure |
| `attachments` | Guidance on reading current and earlier files |
| `analytics` | Role-scoped analytics context |
| `validation` | Generated document and master requirements |
| `custom_records` | Registered record descriptions and links |

Context controls instructions. It does not remove conversation history,
authorize attachments or grant tools. For a single isolated reading, use
`extract`. Avoid editing rendered Markdown headings or wrapping private chat
functions. The core owns request assembly and the provider protocol.

## Shorten an action result

```python
from api.services import register_action


def register_preview(handler):
    register_action(
        "preview_receipt", handler,
        description="Check an incoming receipt and list unresolved questions.",
        parameters={"type": "object", "properties": {"name": {"type": "string"}},
                    "required": ["name"]},
        llm_result=lambda result: {
            "name": result["name"], "questions": result["questions"],
            "total": result["total"], "view_url": result["view_url"],
        },
    )
```

Use `description` to explain when to call your plugin action. Describe each
input in `parameters.properties`, or pass `parameters=api.llm.tool_schema(MyModel)`
with Pydantic field descriptions. These definitions are shared across profiles.
Put turn-specific instructions in the profile. Profiles select existing tools
and leave their descriptions and parameter schemas unchanged.

A synchronous `llm_result` receives a deep copy of the successful result after
multimodal parts are separated and before the chat size limit. Return a
JSON-compatible value. Keep identifiers, links, warnings, quantities, units,
decision tokens and any information the next step requires. Errors bypass the
callback. The core preserves `_validation` and applies the
[tool result budget](tool-result-limits.md) to the model copy.

The normal REST response, MCP result, events and bounded audit trace keep
their existing formats. A formatter failure uses the bounded original and
never repeats the action. Perform access checks and redaction in the handler
because the projection only optimizes model input.

## Verification

Run `python -m tests.test_chat_plugins` for synthetic extraction, budget,
dispatch and projection checks. Run `tests.test_chat_steps`,
`tests.test_tool_permissions` and `tests.test_llm_pricing` as Python modules
when changing the loop. Test a deployment against a locally built wheel in
an isolated environment. Importing the source checkout directly can also
mount its built frontend and intercept the deployment's own routes.
