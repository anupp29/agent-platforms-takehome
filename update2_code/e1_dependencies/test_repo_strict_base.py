import unittest

from repo_strict_base_guard import BaseBranchDriftError, resolve_base_checkout_plan


class TestRepoStrictBaseGuard(unittest.TestCase):
    def test_strict_dependency_fails_when_branch_deleted(self) -> None:
        with self.assertRaises(BaseBranchDriftError) as ctx:
            resolve_base_checkout_plan(
                base_branch="bgagent/task_a/add-col",
                origin_ref_exists=False,
                actual_base_sha=None,
                strict_base_ref=True,
                expected_base_sha="abc123",
            )
        self.assertEqual(ctx.exception.code, "BASE_BRANCH_DRIFT")

    def test_strict_dependency_fails_when_force_pushed(self) -> None:
        with self.assertRaises(BaseBranchDriftError) as ctx:
            resolve_base_checkout_plan(
                base_branch="bgagent/task_a/add-col",
                origin_ref_exists=True,
                actual_base_sha="new999",
                strict_base_ref=True,
                expected_base_sha="abc123",
            )
        self.assertEqual(ctx.exception.code, "BASE_BRANCH_DRIFT")

    def test_strict_dependency_succeeds_on_exact_sha_match(self) -> None:
        plan = resolve_base_checkout_plan(
            base_branch="bgagent/task_a/add-col",
            origin_ref_exists=True,
            actual_base_sha="abc123",
            strict_base_ref=True,
            expected_base_sha="abc123",
        )
        self.assertEqual(plan.base_ref, "origin/bgagent/task_a/add-col")
        self.assertEqual(plan.pr_base, "bgagent/task_a/add-col")
        self.assertFalse(plan.fallback_used)

    def test_strict_dependency_falls_back_when_predecessor_merged_and_branch_deleted(self) -> None:
        # Squash-merge + auto-delete branch while the child waited in the queue: NOT drift.
        plan = resolve_base_checkout_plan(
            base_branch="bgagent/task_a/add-col",
            origin_ref_exists=False,
            actual_base_sha=None,
            strict_base_ref=True,
            expected_base_sha="abc123",
            predecessor_merged=True,
        )
        self.assertEqual(plan.base_ref, "HEAD")
        self.assertIsNone(plan.pr_base)
        self.assertTrue(plan.fallback_used)

    def test_strict_dependency_ignores_sha_drift_once_predecessor_merged(self) -> None:
        plan = resolve_base_checkout_plan(
            base_branch="bgagent/task_a/add-col",
            origin_ref_exists=True,
            actual_base_sha="new999",
            strict_base_ref=True,
            expected_base_sha="abc123",
            predecessor_merged=True,
        )
        self.assertEqual(plan.base_ref, "HEAD")
        self.assertTrue(plan.fallback_used)

    def test_missing_branch_without_merge_still_fails_closed(self) -> None:
        with self.assertRaises(BaseBranchDriftError):
            resolve_base_checkout_plan(
                base_branch="bgagent/task_a/add-col",
                origin_ref_exists=False,
                actual_base_sha=None,
                strict_base_ref=True,
                expected_base_sha="abc123",
                predecessor_merged=False,
            )


if __name__ == "__main__":
    unittest.main()
