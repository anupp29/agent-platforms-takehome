"""Strict base-branch & SHA pinning guard for ABCA agent/src/repo.py (E1 change).

agent/src/repo.py:846-857 deliberately falls back to the default branch when the base branch is
missing on origin (predecessor PR merged and branch deleted). That is correct when the predecessor
MERGED and wrong when the branch vanished or was force-pushed for any other reason. For dependency
children (strict_base_ref=True) this guard keeps the fallback only for the merged case:

  predecessor merged            -> intentional fallback to default branch (no error)
  branch missing, not merged    -> BASE_BRANCH_DRIFT (fail closed)
  branch moved off verified SHA -> BASE_BRANCH_DRIFT (fail closed)

``predecessor_merged`` must come from GitHub PR state read at checkout time (for example
``gh pr list --head <branch> --state merged --json number``), not from a value cached at release,
because a queued child can outlive the predecessor's merge.
"""

from __future__ import annotations

from dataclasses import dataclass


class BaseBranchDriftError(RuntimeError):
    """Raised with BASE_BRANCH_DRIFT classification when upstream ref is missing or drifted."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


@dataclass(frozen=True)
class BaseCheckoutPlan:
    base_ref: str
    pr_base: str | None
    fallback_used: bool
    note: str | None = None


def resolve_base_checkout_plan(
    *,
    base_branch: str | None,
    origin_ref_exists: bool,
    actual_base_sha: str | None,
    strict_base_ref: bool = False,
    expected_base_sha: str | None = None,
    predecessor_merged: bool = False,
) -> BaseCheckoutPlan:
    """Resolve git base branch with fail-closed SHA drift protection for dependency tasks."""
    if not base_branch:
        return BaseCheckoutPlan(base_ref="HEAD", pr_base=None, fallback_used=False)

    if strict_base_ref and predecessor_merged:
        return BaseCheckoutPlan(
            base_ref="HEAD",
            pr_base=None,
            fallback_used=True,
            note=f"predecessor of '{base_branch}' is merged; branched off default intentionally",
        )

    if origin_ref_exists:
        if strict_base_ref and expected_base_sha and actual_base_sha != expected_base_sha:
            raise BaseBranchDriftError(
                "BASE_BRANCH_DRIFT",
                (
                    f"Predecessor branch 'origin/{base_branch}' moved to {actual_base_sha!r}, "
                    f"expected verified SHA {expected_base_sha!r}."
                ),
            )
        return BaseCheckoutPlan(
            base_ref=f"origin/{base_branch}",
            pr_base=base_branch,
            fallback_used=False,
        )

    if strict_base_ref:
        raise BaseBranchDriftError(
            "BASE_BRANCH_DRIFT",
            (
                f"Required predecessor branch 'origin/{base_branch}' is missing from origin; "
                "refusing silent fallback to repository default branch."
            ),
        )

    # Preserve legacy non-strict fallback when an unchained stacked PR branch was merged/deleted.
    return BaseCheckoutPlan(
        base_ref="HEAD",
        pr_base=None,
        fallback_used=True,
        note=f"base branch '{base_branch}' not on origin; branched off default instead",
    )
