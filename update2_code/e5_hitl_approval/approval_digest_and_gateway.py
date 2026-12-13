"""Stateless HITL Checkpoint, Cryptographic Action Digest & Payment MCP Verification (E5).

Demonstrates:
  1. Canonical deterministic JSON hashing (sorted-key compact JSON, RFC 8785-style —
     not full JCS) over tool name, arguments, target resource, and ``base_state_hash``
     (git blob SHA or order state hash) to prevent TOCTOU mutations.
  2. Single-use HMAC-SHA256 approval tokens verified and atomically consumed at
     the executing gateway boundary (never trusted from agent memory/flags).
  3. Cross-pod stateless pause/resume using durable SQL checkpoints: Pod A
     pauses and exits memory; a distinct Pod B resumes upon human approval.
  4. Upstream payment Idempotency-Key = ``approval_id`` so a gateway crash after
     charging/refunding never double-executes on retry.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import sqlite3
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any


def canonical_json(obj: Any) -> str:
    """Serialize data deterministically (sorted keys, no extra whitespace, RFC-8785 style)."""
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=True)


def compute_action_digest(
    *,
    tool_name: str,
    normalized_args: dict[str, Any],
    target_resource: str,
    base_state_hash: str,
) -> str:
    """Compute SHA-256 over the canonical payload including pre-execution state."""
    payload = {
        "base_state_hash": base_state_hash,
        "normalized_args": normalized_args,
        "target_resource": target_resource,
        "tool_name": tool_name,
    }
    return "sha256:" + hashlib.sha256(canonical_json(payload).encode("utf-8")).hexdigest()


class ApprovalError(RuntimeError):
    def __init__(self, status_code: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message


class DurableApprovalStore:
    """ACID durable store modeling Postgres approvals + session_checkpoints tables."""

    def __init__(self, signing_secret: bytes) -> None:
        self._conn = sqlite3.connect(":memory:", check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        self._signing_secret = signing_secret
        self._conn.executescript(
            """
            CREATE TABLE approvals (
                approval_id TEXT PRIMARY KEY,
                workload_type TEXT NOT NULL,
                session_or_task_id TEXT NOT NULL,
                requester_user_id TEXT NOT NULL,
                approver_role_required TEXT NOT NULL,
                tool_name TEXT NOT NULL,
                target_resource TEXT NOT NULL,
                action_digest TEXT NOT NULL,
                base_state_hash TEXT NOT NULL,
                preview_json TEXT NOT NULL,
                status TEXT NOT NULL,
                expires_at_epoch INTEGER NOT NULL,
                decided_by TEXT,
                decided_at_epoch INTEGER,
                consumed_at_epoch INTEGER
            );
            CREATE TABLE session_checkpoints (
                session_id TEXT PRIMARY KEY,
                messages_json TEXT NOT NULL,
                pending_tool_json TEXT NOT NULL,
                status TEXT NOT NULL
            );
            """
        )

    def create_pending(
        self,
        *,
        approval_id: str,
        workload_type: str,
        session_or_task_id: str,
        requester_user_id: str,
        approver_role_required: str,
        tool_name: str,
        target_resource: str,
        action_digest: str,
        base_state_hash: str,
        preview: dict[str, Any],
        expires_at_epoch: int,
    ) -> None:
        with self._conn:
            self._conn.execute(
                """
                INSERT INTO approvals (
                    approval_id, workload_type, session_or_task_id, requester_user_id,
                    approver_role_required, tool_name, target_resource, action_digest,
                    base_state_hash, preview_json, status, expires_at_epoch
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?)
                """,
                (
                    approval_id,
                    workload_type,
                    session_or_task_id,
                    requester_user_id,
                    approver_role_required,
                    tool_name,
                    target_resource,
                    action_digest,
                    base_state_hash,
                    canonical_json(preview),
                    expires_at_epoch,
                ),
            )

    def save_checkpoint(
        self,
        *,
        session_id: str,
        messages: list[dict[str, str]],
        pending_tool: dict[str, Any],
        status: str,
    ) -> None:
        with self._conn:
            self._conn.execute(
                """
                INSERT INTO session_checkpoints (session_id, messages_json, pending_tool_json, status)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(session_id) DO UPDATE SET
                    messages_json = excluded.messages_json,
                    pending_tool_json = excluded.pending_tool_json,
                    status = excluded.status
                """,
                (session_id, canonical_json(messages), canonical_json(pending_tool), status),
            )

    def load_checkpoint(self, session_id: str) -> dict[str, Any] | None:
        row = self._conn.execute(
            "SELECT * FROM session_checkpoints WHERE session_id = ?", (session_id,)
        ).fetchone()
        if not row:
            return None
        return {
            "session_id": row["session_id"],
            "messages": json.loads(row["messages_json"]),
            "pending_tool": json.loads(row["pending_tool_json"]),
            "status": row["status"],
        }

    def get_approval(self, approval_id: str) -> dict[str, Any] | None:
        row = self._conn.execute(
            "SELECT * FROM approvals WHERE approval_id = ?", (approval_id,)
        ).fetchone()
        return dict(row) if row else None

    def approve(
        self,
        *,
        approval_id: str,
        actor_id: str,
        actor_roles: set[str],
        expected_action_digest: str,
        now_epoch: int,
        disallow_self_approval: bool = True,
    ) -> str:
        """Transition PENDING -> APPROVED conditionally and mint a digest-bound token."""
        row = self.get_approval(approval_id)
        if not row:
            raise ApprovalError(404, "APPROVAL_NOT_FOUND", f"Unknown approval {approval_id}.")
        if row["approver_role_required"] not in actor_roles:
            raise ApprovalError(
                403,
                "ROLE_FORBIDDEN",
                f"Role {row['approver_role_required']!r} is required to approve.",
            )
        if disallow_self_approval and actor_id == row["requester_user_id"]:
            raise ApprovalError(
                403,
                "SELF_APPROVAL_FORBIDDEN",
                "Requester cannot self-approve critical financial/CI actions.",
            )
        if row["action_digest"] != expected_action_digest:
            raise ApprovalError(
                409,
                "DIGEST_MISMATCH",
                "Reviewed action_digest does not match pending request.",
            )
        if now_epoch >= int(row["expires_at_epoch"]):
            self.expire_stale(now_epoch=now_epoch)
            raise ApprovalError(410, "APPROVAL_EXPIRED", "Approval window already expired.")

        with self._conn:
            cur = self._conn.execute(
                """
                UPDATE approvals
                SET status = 'APPROVED', decided_by = ?, decided_at_epoch = ?
                WHERE approval_id = ?
                  AND status = 'PENDING'
                  AND action_digest = ?
                  AND expires_at_epoch > ?
                """,
                (actor_id, now_epoch, approval_id, expected_action_digest, now_epoch),
            )
        if cur.rowcount != 1:
            raise ApprovalError(409, "APPROVAL_CONFLICT", "Approval could not transition from PENDING.")

        return self._mint_token(approval_id, expected_action_digest, actor_id, row["expires_at_epoch"])

    def verify_and_consume(
        self,
        *,
        approval_id: str,
        approval_token: str,
        recomputed_digest: str,
        now_epoch: int,
    ) -> dict[str, Any]:
        """Verify HMAC token + recomputed digest + atomically flip APPROVED -> CONSUMED."""
        row = self.get_approval(approval_id)
        if not row:
            raise ApprovalError(404, "APPROVAL_NOT_FOUND", "Unknown approval.")

        expected_sig = self._mint_token(
            approval_id,
            recomputed_digest,
            row["decided_by"] or "",
            int(row["expires_at_epoch"]),
        )
        if not hmac.compare_digest(approval_token, expected_sig):
            raise ApprovalError(403, "DIGEST_MISMATCH", "Approval token failed cryptographic digest check.")

        if now_epoch >= int(row["expires_at_epoch"]):
            raise ApprovalError(410, "APPROVAL_EXPIRED", "Approval token expired.")

        with self._conn:
            cur = self._conn.execute(
                """
                UPDATE approvals
                SET status = 'CONSUMED', consumed_at_epoch = ?
                WHERE approval_id = ?
                  AND status = 'APPROVED'
                  AND action_digest = ?
                  AND expires_at_epoch > ?
                """,
                (now_epoch, approval_id, recomputed_digest, now_epoch),
            )
        if cur.rowcount != 1:
            latest = self.get_approval(approval_id)
            if latest and latest["status"] == "CONSUMED":
                raise ApprovalError(409, "APPROVAL_ALREADY_CONSUMED", "Single-use approval was already consumed.")
            raise ApprovalError(409, "APPROVAL_NOT_APPROVED", f"Approval state is {latest['status'] if latest else 'missing'}.")

        return row

    def expire_stale(self, *, now_epoch: int) -> int:
        with self._conn:
            cur = self._conn.execute(
                """
                UPDATE approvals
                SET status = 'TIMED_OUT'
                WHERE status = 'PENDING' AND expires_at_epoch <= ?
                """,
                (now_epoch,),
            )
            expired = cur.rowcount
            self._conn.execute(
                """
                UPDATE session_checkpoints
                SET status = 'TIMED_OUT'
                WHERE status = 'AWAITING_APPROVAL'
                  AND EXISTS (
                    SELECT 1 FROM approvals a
                    WHERE a.session_or_task_id = session_checkpoints.session_id
                      AND a.status = 'TIMED_OUT'
                  )
                """
            )
            return expired

    def _mint_token(self, approval_id: str, action_digest: str, actor_id: str, exp: int) -> str:
        msg = f"{approval_id}|{action_digest}|{actor_id}|{exp}".encode("utf-8")
        return hmac.new(self._signing_secret, msg, hashlib.sha256).hexdigest()


@dataclass
class OrderRecord:
    order_id: str
    customer_id: str
    amount_cents: int
    refunded_cents: int = 0

    @property
    def base_state_hash(self) -> str:
        return hashlib.sha256(
            f"{self.order_id}:{self.amount_cents}:{self.refunded_cents}".encode("utf-8")
        ).hexdigest()[:16]


class PaymentMCPGateway:
    """Billing tool boundary — ONLY place allowed to call upstream payment API."""

    def __init__(self, store: DurableApprovalStore, orders: dict[str, OrderRecord]) -> None:
        self._store = store
        self._orders = orders
        self.upstream_calls: list[dict[str, Any]] = []

    def issue_refund(
        self,
        *,
        order_id: str,
        amount_cents: int,
        approval_id: str,
        approval_token: str,
        now_epoch: int,
    ) -> dict[str, Any]:
        order = self._orders.get(order_id)
        if order is None:
            raise ApprovalError(404, "ORDER_NOT_FOUND", f"Unknown order {order_id}.")
        recomputed = compute_action_digest(
            tool_name="issue_refund",
            normalized_args={"amount_cents": amount_cents, "order_id": order_id},
            target_resource=f"order:{order_id}",
            base_state_hash=order.base_state_hash,
        )
        # Verify & atomically consume token before any external payment call.
        self._store.verify_and_consume(
            approval_id=approval_id,
            approval_token=approval_token,
            recomputed_digest=recomputed,
            now_epoch=now_epoch,
        )
        # Execute upstream with Idempotency-Key = approval_id.
        order.refunded_cents += amount_cents
        receipt = {
            "idempotency_key": approval_id,
            "order_id": order_id,
            "refunded_cents": amount_cents,
            "timestamp": datetime.fromtimestamp(now_epoch, tz=timezone.utc).isoformat(),
        }
        self.upstream_calls.append(receipt)
        return receipt
