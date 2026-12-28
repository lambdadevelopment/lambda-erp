"""Deployment chat profiles. Select once from the current operator request."""

from dataclasses import dataclass
import re
from typing import Callable, Iterable


@dataclass(frozen=True)
class ChatRequest:
    """Routing metadata. Excludes filenames, file contents and model output."""
    text: str
    channel: str
    has_attachments: bool
    recent_user_messages: tuple[str, ...] = ()


@dataclass(frozen=True)
class ChatProfile:
    name: str
    matches: Callable[[ChatRequest], bool] | None
    tools: frozenset[str]
    context: frozenset[str]
    instructions: str
    required_tool: str | None
    summary: str | None = None
    eligible: Callable[[ChatRequest], bool] | None = None


_PROFILES: dict[str, ChatProfile] = {}
_CONTEXT = frozenset({"company", "units", "attachments", "analytics", "validation", "custom_records"})


def register_chat_profile(name: str, *, matches: Callable[[ChatRequest], bool] | None = None,
                          tools: Iterable[str], instructions: str, context: Iterable[str] = (),
                          required_tool: str | None = None,
                          summary: str | None = None,
                          eligible: Callable[[ChatRequest], bool] | None = None) -> None:
    """Register a task at startup. The profile only narrows the caller's tool set.

    Supply a synchronous, pure ``matches`` predicate for deterministic routing,
    a short ``summary`` for fast-model semantic routing, or both. When
    ``summary`` is set, an optional ``eligible`` predicate gates whether the
    profile is offered to the router for a turn. If ``required_tool`` is set,
    the profile applies only to roles allowed to use that tool.
    """
    if not re.fullmatch(r"[a-z][a-z0-9_]*", name) or name == "general":
        raise ValueError("Provide a snake_case profile name (other than 'general')")
    if matches is None and summary is None:
        raise ValueError("Provide a deterministic matches predicate, a router summary, or both")
    if matches is not None and not callable(matches):
        raise ValueError("matches must be callable")
    if eligible is not None and not callable(eligible):
        raise ValueError("eligible must be callable")
    if summary is not None and (not isinstance(summary, str) or not summary.strip()):
        raise ValueError("summary must be a non-empty string")
    if isinstance(tools, str) or isinstance(context, str):
        raise ValueError("Pass collections of tool and context names")
    tools, context = frozenset(tools), frozenset(context)
    if not tools or not all(isinstance(t, str) and t for t in tools):
        raise ValueError("A chat profile needs named tools")
    if required_tool is not None and required_tool not in tools:
        raise ValueError("required_tool must be in tools")
    if context - _CONTEXT:
        raise ValueError(f"Unknown chat context: {sorted(context - _CONTEXT)}")
    if not isinstance(instructions, str) or not instructions.strip():
        raise ValueError("Missing chat profile instructions")
    _PROFILES[name] = ChatProfile(
        name, matches, tools, context, instructions, required_tool,
        summary=summary.strip() if summary is not None else None,
        eligible=eligible,
    )


def select_profile(request: ChatRequest, role: str | None) -> ChatProfile | None:
    from api.tool_permissions import tool_allowed

    selected = None
    for profile in _PROFILES.values():
        if profile.matches is None:
            continue
        if profile.required_tool and not tool_allowed(profile.required_tool, role):
            continue
        if profile.matches(request):
            if selected:
                raise ValueError(f"Overlapping chat profiles: {selected.name}, {profile.name}")
            selected = profile
    return selected


def routable_profiles(request: ChatRequest, role: str | None) -> list[ChatProfile]:
    """Return profiles eligible for fast-model routing on this turn."""
    from api.tool_permissions import tool_allowed

    candidates = []
    for profile in _PROFILES.values():
        if not profile.summary:
            continue
        if profile.required_tool and not tool_allowed(profile.required_tool, role):
            continue
        if profile.eligible is not None and not profile.eligible(request):
            continue
        candidates.append(profile)
    return candidates
