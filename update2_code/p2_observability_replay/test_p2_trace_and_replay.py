import unittest

from otel_trace_and_replay import (
    FixedObservabilityFacade,
    ReplaySafetyError,
    RunIndexRecord,
    RunLedgerStore,
    TraceContext,
    canonical_args_sha256,
    replay_recorded_run,
    scrub_sensitive,
)


class _DummyProviderOnlyBaseContract:
    """Models OpenTelemetryProvider without public setup_tracing/metrics/logging methods."""

    def __init__(self) -> None:
        self.setup_ran = True  # Already ran _setup_* internally during __init__

    def get_tracer(self, name: str):
        return {"tracer": name}

    def get_meter(self, name: str):
        return {"meter": name}

    def get_logger(self, name: str):
        return {"logger": name}


class TestP2TraceAndReplay(unittest.TestCase):
    def test_observability_facade_succeeds_without_setup_methods(self) -> None:
        provider = _DummyProviderOnlyBaseContract()
        facade = FixedObservabilityFacade("agentic-chat", provider)
        self.assertEqual(facade.tracer["tracer"], "agentic-chat")

    def test_w3c_traceparent_and_attribution_headers_propagate(self) -> None:
        incoming = {"traceparent": "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"}
        ctx = TraceContext.from_headers(
            incoming,
            user_id="usr_42",
            team_id="team_platform",
            session_or_task_id="sess_9",
        )
        child = ctx.child_span()
        headers = child.to_outbound_headers(auth_token="jwt-user-token")
        self.assertEqual(ctx.trace_id, "4bf92f3577b34da6a3ce929d0e0e4736")
        self.assertTrue(headers["traceparent"].startswith("00-4bf92f3577b34da6a3ce929d0e0e4736-"))
        self.assertNotEqual(child.span_id, ctx.span_id)
        self.assertEqual(headers["x-user-id"], "usr_42")
        self.assertEqual(headers["x-team-id"], "team_platform")
        self.assertEqual(headers["Authorization"], "Bearer jwt-user-token")

        all_zero_ctx = TraceContext.from_headers(
            {"traceparent": "00-00000000000000000000000000000000-0000000000000000-01"},
            user_id="usr_42",
            team_id="team_platform",
            session_or_task_id="sess_9",
        )
        self.assertNotEqual(all_zero_ctx.trace_id, "0" * 32)

    def test_pii_and_secrets_scrubbed_before_ledger_persist(self) -> None:
        store = RunLedgerStore()
        uri = "s3://run-ledger/team_a/2026-12-08/trace1.jsonl.zst"
        store.append_event(
            uri,
            "4bf92f3577b34da6a3ce929d0e0e4736",
            "TOOL_CALL",
            {
                "tool_name": "fetch_order",
                "args_sha256": "abc",
                "output": "Authorization: Bearer eyJhbGciOi.secret.sig card 4111-1111-1111-1234 AKIAIOSFODNN7EXAMPLE ghp_1234567890abcdefghijklmnop",
            },
        )
        recorded = store.ledgers[uri][0].payload["output"]
        self.assertNotIn("AKIAIOSFODNN7EXAMPLE", recorded)
        self.assertNotIn("eyJhbGciOi", recorded)
        self.assertNotIn("4111-1111-1111-1234", recorded)
        self.assertNotIn("ghp_123456", recorded)

    def test_query_310pm_and_safe_replay_blocks_unrecorded_mutations(self) -> None:
        store = RunLedgerStore()
        trace_id = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
        uri = f"s3://run-ledger/team_a/2026-12-08/{trace_id}.jsonl.zst"
        store.record_index(
            RunIndexRecord(
                trace_id=trace_id,
                user_id="usr_bob",
                team_id="team_payments",
                created_at_epoch=1765206600,  # ~3:10 PM yesterday
                session_or_task_id="sess_bob_1",
                agent_git_sha="9d81c2f",
                prompt_version="v3.2",
                model_id="us.anthropic.claude-sonnet-4-5-20250929-v1:0",
                cost_usd=0.014,
                ledger_uri=uri,
            )
        )
        store.append_event(
            uri,
            trace_id,
            "RUN_STARTED",
            {"prompt_version": "v3.2", "memory_snapshot": ["Discussed invoice #8841"]},
        )
        args = {"order_id": "8841"}
        store.append_event(
            uri,
            trace_id,
            "TOOL_CALL",
            {
                "tool_name": "get_order",
                "args_sha256": canonical_args_sha256(args),
                "output": {"order_id": "8841", "status": "paid", "total_cents": 14900},
            },
        )

        # Operator finds the 3:10 PM run for usr_bob.
        hits = store.query_user_window(user_id="usr_bob", start_epoch=1765206000, end_epoch=1765207200)
        self.assertEqual(len(hits), 1)
        live_mutating_calls: list[str] = []

        # Case 1: Replay matching recorded path returns stubbed output + tagged replay context.
        def replay_happy(started, router, ctx):
            order = router.invoke("get_order", {"order_id": "8841"})
            return {"order": order, "is_replay": ctx.is_replay, "replay_of": ctx.replay_of_trace_id}

        out = replay_recorded_run(store=store, orig_record=hits[0], model_fn=replay_happy)
        self.assertEqual(out["order"]["total_cents"], 14900)
        self.assertTrue(out["is_replay"])
        self.assertEqual(out["replay_of"], trace_id)
        self.assertEqual(len(live_mutating_calls), 0)

        # Case 2: Prompt edit causes model to invoke unrecorded mutating tool -> REPLAY_TOOL_MISS.
        def replay_diverged_mutation(started, router, ctx):
            router.invoke("issue_refund", {"order_id": "8841", "amount_cents": 14900})
            live_mutating_calls.append("SHOULD_NEVER_EXECUTE")
            return {}

        with self.assertRaises(ReplaySafetyError) as err:
            replay_recorded_run(store=store, orig_record=hits[0], model_fn=replay_diverged_mutation)
        self.assertEqual(err.exception.code, "REPLAY_TOOL_MISS")
        self.assertEqual(len(live_mutating_calls), 0)


if __name__ == "__main__":
    unittest.main()
