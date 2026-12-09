"""End-to-End W3C Tracing, Scrubbed S3 Run Ledger & Safe Deterministic Replay (P2).

Directly addresses the verified gaps across both repos:
  1. Fixes ObservabilityFacade <-> OpenTelemetryProvider setup mismatch
     (observability_facade.py calling setup_* while provider defines _setup_*).
  2. Propagates W3C traceparent + x-user-id / x-team-id / x-session-id headers
     across Agent -> MemoryGatewayClient -> LiteLLMGatewayClient.
  3. Scrubs secrets & PII before persisting full canonical events to an
     immutable Run Ledger (avoiding CloudWatch 4,000-char truncation).
  4. Executes safe deterministic replay (REPLAY_MODE=STUBBED_TOOLS): matches
     recorded tool outputs by (tool_name, args_sha256) and fails closed on
     unrecorded mutating tool calls with REPLAY_TOOL_MISS.
"""

from __future__ import annotations

import hashlib
import json
import re
import secrets
from dataclasses import dataclass, field
from typing import Any, Callable


_TRACEPARENT_RE = re.compile(r"^00-(?!0{32})([0-9a-f]{32})-(?!0{16})([0-9a-f]{16})-[0-9a-f]{2}$")

_SCRUB_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("AWS_KEY", re.compile(r"(?:AKIA|ASIA)[0-9A-Z]{16}")),
    ("GITHUB_TOKEN", re.compile(r"(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{22,}")),
    ("BEARER", re.compile(r"Bearer\s+[A-Za-z0-9\-._~+/]+=*", re.IGNORECASE)),
    ("CARD_PAN", re.compile(r"\b(?:\d[ -]*?){13,16}\b")),
]


def scrub_sensitive(obj: Any) -> Any:
    """Recursively redact secrets and card numbers before writing ledger artifacts."""
    if isinstance(obj, str):
        out = obj
        for name, pat in _SCRUB_PATTERNS:
            out = pat.sub(f"[REDACTED:{name}]", out)
        return out
    if isinstance(obj, list):
        return [scrub_sensitive(item) for item in obj]
    if isinstance(obj, dict):
        return {k: scrub_sensitive(v) for k, v in obj.items()}
    return obj


def canonical_args_sha256(args: dict[str, Any]) -> str:
    payload = json.dumps(args, sort_keys=True, separators=(",", ":"), ensure_ascii=True)
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


@dataclass(frozen=True)
class TraceContext:
    trace_id: str
    span_id: str
    user_id: str
    team_id: str
    session_or_task_id: str
    is_replay: bool = False
    replay_of_trace_id: str | None = None

    @classmethod
    def from_headers(
        cls,
        headers: dict[str, str],
        *,
        user_id: str,
        team_id: str,
        session_or_task_id: str,
    ) -> TraceContext:
        raw = headers.get("traceparent") or headers.get("Traceparent") or ""
        m = _TRACEPARENT_RE.match(raw.strip().lower())
        trace_id = m.group(1) if m else secrets.token_hex(16)
        return cls(
            trace_id=trace_id,
            span_id=secrets.token_hex(8),
            user_id=user_id,
            team_id=team_id,
            session_or_task_id=session_or_task_id,
        )

    def child_span(self) -> TraceContext:
        return TraceContext(
            trace_id=self.trace_id,
            span_id=secrets.token_hex(8),
            user_id=self.user_id,
            team_id=self.team_id,
            session_or_task_id=self.session_or_task_id,
            is_replay=self.is_replay,
            replay_of_trace_id=self.replay_of_trace_id,
        )

    def to_outbound_headers(self, *, auth_token: str | None = None) -> dict[str, str]:
        """Inject W3C traceparent and caller attribution headers for LiteLLM/Memory gateways."""
        hdrs = {
            "traceparent": f"00-{self.trace_id}-{self.span_id}-01",
            "x-trace-id": self.trace_id,
            "x-user-id": self.user_id,
            "x-team-id": self.team_id,
            "x-session-id": self.session_or_task_id,
        }
        if auth_token:
            hdrs["Authorization"] = f"Bearer {auth_token}"
        if self.is_replay and self.replay_of_trace_id:
            hdrs["x-replay-of-trace-id"] = self.replay_of_trace_id
        return hdrs


class FixedObservabilityFacade:
    """Safe facade honoring BaseObservabilityProvider contract (get_tracer/meter/logger)."""

    def __init__(self, service_name: str, provider: Any) -> None:
        self.service_name = service_name
        self.provider = provider
        # Call setup_* only if optional hook is implemented (never crash on OpenTelemetryProvider).
        for hook_name in ("setup_tracing", "setup_metrics", "setup_logging"):
            hook = getattr(provider, hook_name, None)
            if callable(hook):
                hook()
        self.tracer = provider.get_tracer(service_name)
        self.meter = provider.get_meter(service_name)
        self.logger = provider.get_logger(service_name)


@dataclass(frozen=True)
class LedgerEvent:
    seq: int
    event_type: str  # RUN_STARTED | MEMORY_RETRIEVED | TOOL_CALL | LLM_TURN | RUN_FINISHED
    trace_id: str
    payload: dict[str, Any]


@dataclass(frozen=True)
class RunIndexRecord:
    trace_id: str
    user_id: str
    team_id: str
    created_at_epoch: int
    session_or_task_id: str
    agent_git_sha: str
    prompt_version: str
    model_id: str
    cost_usd: float
    ledger_uri: str


class RunLedgerStore:
    """In-memory model of RunTraceIndex + encrypted KMS S3 Run Ledger (.jsonl.zst)."""

    def __init__(self) -> None:
        self.index: list[RunIndexRecord] = []
        self.ledgers: dict[str, list[LedgerEvent]] = {}

    def append_event(self, ledger_uri: str, trace_id: str, event_type: str, payload: dict[str, Any]) -> None:
        events = self.ledgers.setdefault(ledger_uri, [])
        events.append(
            LedgerEvent(
                seq=len(events) + 1,
                event_type=event_type,
                trace_id=trace_id,
                payload=scrub_sensitive(payload),
            )
        )

    def record_index(self, rec: RunIndexRecord) -> None:
        self.index.append(rec)

    def query_user_window(self, *, user_id: str, start_epoch: int, end_epoch: int) -> list[RunIndexRecord]:
        return [
            r
            for r in self.index
            if r.user_id == user_id and start_epoch <= r.created_at_epoch <= end_epoch
        ]


class ReplaySafetyError(RuntimeError):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


@dataclass
class ReplayToolRouter:
    """Stubbed tool router used under REPLAY_MODE=STUBBED_TOOLS."""

    recorded_calls: dict[tuple[str, str], Any] = field(default_factory=dict)
    readonly_tools: set[str] = field(default_factory=lambda: {"calculator", "get_order", "search_docs"})
    readonly_live_handlers: dict[str, Callable[[dict[str, Any]], Any]] = field(default_factory=dict)
    allow_readonly_live: bool = False
    mutating_outbound_count: int = 0

    @classmethod
    def from_ledger(
        cls,
        events: list[LedgerEvent],
        *,
        allow_readonly_live: bool = False,
        readonly_live_handlers: dict[str, Callable[[dict[str, Any]], Any]] | None = None,
    ) -> ReplayToolRouter:
        recorded: dict[tuple[str, str], Any] = {}
        for ev in events:
            if ev.event_type == "TOOL_CALL":
                tname = ev.payload["tool_name"]
                args_hash = ev.payload["args_sha256"]
                recorded[(tname, args_hash)] = ev.payload["output"]
        return cls(
            recorded_calls=recorded,
            allow_readonly_live=allow_readonly_live,
            readonly_live_handlers=readonly_live_handlers or {},
        )

    def invoke(self, tool_name: str, args: dict[str, Any]) -> Any:
        args_hash = canonical_args_sha256(args)
        key = (tool_name, args_hash)
        if key in self.recorded_calls:
            return self.recorded_calls[key]

        if self.allow_readonly_live and tool_name in self.readonly_tools and tool_name in self.readonly_live_handlers:
            return self.readonly_live_handlers[tool_name](args)

        # Never execute live mutating actions or unrecorded calls during safe replay.
        raise ReplaySafetyError(
            "REPLAY_TOOL_MISS",
            f"Refusing live execution of tool {tool_name!r} (args_sha256={args_hash[:12]}) in STUBBED_TOOLS mode.",
        )


def replay_recorded_run(
    *,
    store: RunLedgerStore,
    orig_record: RunIndexRecord,
    model_fn: Callable[[dict[str, Any], ReplayToolRouter, TraceContext], dict[str, Any]],
    allow_readonly_live: bool = False,
    readonly_live_handlers: dict[str, Callable[[dict[str, Any]], Any]] | None = None,
) -> dict[str, Any]:
    """Re-run a historical trace safely inside an isolated stubbed-tool replay context."""
    events = store.ledgers[orig_record.ledger_uri]
    router = ReplayToolRouter.from_ledger(
        events,
        allow_readonly_live=allow_readonly_live,
        readonly_live_handlers=readonly_live_handlers,
    )
    replay_ctx = TraceContext(
        trace_id=secrets.token_hex(16),
        span_id=secrets.token_hex(8),
        user_id=orig_record.user_id,
        team_id=orig_record.team_id,
        session_or_task_id=orig_record.session_or_task_id,
        is_replay=True,
        replay_of_trace_id=orig_record.trace_id,
    )
    started = next(e.payload for e in events if e.event_type == "RUN_STARTED")
    return model_fn(started, router, replay_ctx)
