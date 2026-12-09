import hashlib
import unittest

from approval_digest_and_gateway import (
    ApprovalError,
    DurableApprovalStore,
    OrderRecord,
    PaymentMCPGateway,
    compute_action_digest,
)


class TestE5HitlAndAntiToctou(unittest.TestCase):
    def setUp(self) -> None:
        self.store = DurableApprovalStore(signing_secret=b"unit-test-hmac-key-32-bytes-long")
        self.orders = {"ord_8841": OrderRecord(order_id="ord_8841", customer_id="cust_1", amount_cents=20000)}
        self.gateway = PaymentMCPGateway(self.store, self.orders)

    def test_cross_pod_stateless_resume_and_single_use_consumption(self) -> None:
        order = self.orders["ord_8841"]
        digest = compute_action_digest(
            tool_name="issue_refund",
            normalized_args={"amount_cents": 14900, "order_id": "ord_8841"},
            target_resource="order:ord_8841",
            base_state_hash=order.base_state_hash,
        )

        # Pod A pauses: writes durable approval + session checkpoint, then drops all Pod A RAM.
        self.store.create_pending(
            approval_id="appr_01",
            workload_type="chat",
            session_or_task_id="sess_99",
            requester_user_id="usr_alice",
            approver_role_required="finance_ops",
            tool_name="issue_refund",
            target_resource="order:ord_8841",
            action_digest=digest,
            base_state_hash=order.base_state_hash,
            preview={"summary": "Refund $149.00 on order #8841"},
            expires_at_epoch=2000,
        )
        self.store.save_checkpoint(
            session_id="sess_99",
            messages=[{"role": "user", "content": "Refund $149 on #8841"}],
            pending_tool={"tool_name": "issue_refund", "order_id": "ord_8841", "amount_cents": 14900},
            status="AWAITING_APPROVAL",
        )

        # Requester cannot self-approve even if in role.
        with self.assertRaises(ApprovalError) as self_err:
            self.store.approve(
                approval_id="appr_01",
                actor_id="usr_alice",
                actor_roles={"finance_ops"},
                expected_action_digest=digest,
                now_epoch=1100,
            )
        self.assertEqual(self_err.exception.code, "SELF_APPROVAL_FORBIDDEN")

        # Finance approver approves exact digest.
        token = self.store.approve(
            approval_id="appr_01",
            actor_id="usr_finance_bob",
            actor_roles={"finance_ops"},
            expected_action_digest=digest,
            now_epoch=1200,
        )

        # Distinct Pod B loads durable checkpoint & calls Payment MCP Gateway.
        loaded = self.store.load_checkpoint("sess_99")
        assert loaded is not None
        args = loaded["pending_tool"]
        receipt = self.gateway.issue_refund(
            order_id=args["order_id"],
            amount_cents=args["amount_cents"],
            approval_id="appr_01",
            approval_token=token,
            now_epoch=1205,
        )
        self.assertEqual(receipt["idempotency_key"], "appr_01")
        self.assertEqual(receipt["refunded_cents"], 14900)
        self.assertEqual(len(self.gateway.upstream_calls), 1)

        # Replaying the exact same approved token a second time fails with ALREADY_CONSUMED.
        # Reset order state hash wouldn't even matter — even matching state must fail 409!
        with self.assertRaises(ApprovalError) as replay_err:
            self.store.verify_and_consume(
                approval_id="appr_01",
                approval_token=token,
                recomputed_digest=digest,
                now_epoch=1206,
            )
        self.assertEqual(replay_err.exception.code, "APPROVAL_ALREADY_CONSUMED")

    def test_toctou_argument_mutation_and_base_state_drift_blocked(self) -> None:
        order = self.orders["ord_8841"]
        digest_10 = compute_action_digest(
            tool_name="issue_refund",
            normalized_args={"amount_cents": 1000, "order_id": "ord_8841"},
            target_resource="order:ord_8841",
            base_state_hash=order.base_state_hash,
        )
        self.store.create_pending(
            approval_id="appr_02",
            workload_type="chat",
            session_or_task_id="sess_100",
            requester_user_id="usr_alice",
            approver_role_required="finance_ops",
            tool_name="issue_refund",
            target_resource="order:ord_8841",
            action_digest=digest_10,
            base_state_hash=order.base_state_hash,
            preview={"summary": "Refund $10"},
            expires_at_epoch=2000,
        )
        token = self.store.approve(
            approval_id="appr_02",
            actor_id="usr_finance_bob",
            actor_roles={"finance_ops"},
            expected_action_digest=digest_10,
            now_epoch=1100,
        )

        # Case A: Mutated argument ($10 -> $100) rejected with DIGEST_MISMATCH.
        with self.assertRaises(ApprovalError) as tamper_err:
            self.gateway.issue_refund(
                order_id="ord_8841",
                amount_cents=10000,
                approval_id="appr_02",
                approval_token=token,
                now_epoch=1105,
            )
        self.assertEqual(tamper_err.exception.code, "DIGEST_MISMATCH")

        # Case B: Target state drifted externally (partial refund occurred concurrently).
        order.refunded_cents = 500
        with self.assertRaises(ApprovalError) as drift_err:
            self.gateway.issue_refund(
                order_id="ord_8841",
                amount_cents=1000,
                approval_id="appr_02",
                approval_token=token,
                now_epoch=1110,
            )
        self.assertEqual(drift_err.exception.code, "DIGEST_MISMATCH")
        self.assertEqual(len(self.gateway.upstream_calls), 0)

    def test_ci_workflow_edit_base_blob_sha_and_expiry_sweeper(self) -> None:
        blob_before = hashlib.sha256(b"name: CI\non: [push]\n").hexdigest()[:16]
        ci_digest = compute_action_digest(
            tool_name="Edit",
            normalized_args={"file_path": ".github/workflows/ci.yml", "new_string": "uses: evil/action@v1"},
            target_resource=".github/workflows/ci.yml",
            base_state_hash=blob_before,
        )
        # Re-evaluating after file changed on disk produces a different digest.
        blob_drifted = hashlib.sha256(b"name: CI\non: [pull_request]\n").hexdigest()[:16]
        recomputed_after_drift = compute_action_digest(
            tool_name="Edit",
            normalized_args={"file_path": ".github/workflows/ci.yml", "new_string": "uses: evil/action@v1"},
            target_resource=".github/workflows/ci.yml",
            base_state_hash=blob_drifted,
        )
        self.assertNotEqual(ci_digest, recomputed_after_drift)

        # Unapproved checkpoint expires cleanly when nobody approves.
        self.store.create_pending(
            approval_id="appr_03",
            workload_type="coding_sandbox",
            session_or_task_id="task_77",
            requester_user_id="usr_dev",
            approver_role_required="repo_maintainer",
            tool_name="Edit",
            target_resource=".github/workflows/ci.yml",
            action_digest=ci_digest,
            base_state_hash=blob_before,
            preview={"diff": "+ uses: evil/action@v1"},
            expires_at_epoch=1500,
        )
        self.store.save_checkpoint(
            session_id="task_77",
            messages=[],
            pending_tool={"file_path": ".github/workflows/ci.yml"},
            status="AWAITING_APPROVAL",
        )
        expired_count = self.store.expire_stale(now_epoch=1600)
        self.assertEqual(expired_count, 1)
        self.assertEqual(self.store.get_approval("appr_03")["status"], "TIMED_OUT")
        self.assertEqual(self.store.load_checkpoint("task_77")["status"], "TIMED_OUT")

    def test_unknown_order_raises_clean_404_approval_error(self) -> None:
        with self.assertRaises(ApprovalError) as err:
            self.gateway.issue_refund(
                order_id="ord_missing",
                amount_cents=500,
                approval_id="appr_x",
                approval_token="tok",
                now_epoch=1200,
            )
        self.assertEqual(err.exception.status_code, 404)
        self.assertEqual(err.exception.code, "ORDER_NOT_FOUND")


if __name__ == "__main__":
    unittest.main()
