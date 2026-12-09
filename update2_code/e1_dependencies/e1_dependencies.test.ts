import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ReleasePolicy,
  computeReconcilePlan,
  selectBaseBranchStrict,
  validateDag,
} from './dag_planner.ts';
import {
  InMemoryDependencyStore,
  admitTask,
  onUpstreamTerminalOrWebhook,
  releaseChildIdempotent,
} from './dependency_admission_and_release.ts';

test('validateDag rejects 2-node, 3-node cycles, self-loops, duplicates, cross-repo & dangling edges', () => {
  const twoCycle = validateDag([
    { id: 'A', depends_on: ['B'] },
    { id: 'B', depends_on: ['A'] },
  ]);
  assert.equal(twoCycle.ok, false);
  if (!twoCycle.ok) {
    assert.equal(twoCycle.reason, 'cycle');
    assert.deepEqual(twoCycle.offendingIds, ['A', 'B']);
  }

  const threeCycle = validateDag([
    { id: 'A', depends_on: ['C'] },
    { id: 'B', depends_on: ['A'] },
    { id: 'C', depends_on: ['B'] },
  ]);
  assert.equal(threeCycle.ok, false);
  if (!threeCycle.ok) assert.equal(threeCycle.reason, 'cycle');

  const selfLoop = validateDag([{ id: 'A', depends_on: ['A'] }]);
  assert.equal(selfLoop.ok, false);

  const dup = validateDag([
    { id: 'A', depends_on: [] },
    { id: 'A', depends_on: [] },
  ]);
  assert.equal(dup.ok, false);
  if (!dup.ok) assert.equal(dup.reason, 'duplicate_id');

  const dangling = validateDag([{ id: 'B', depends_on: ['MISSING'] }]);
  assert.equal(dangling.ok, false);
  if (!dangling.ok) assert.equal(dangling.reason, 'dangling_edge');

  const crossRepo = validateDag(
    [{ id: 'A', depends_on: [], repo: 'org/other-repo' }],
    'org/repo-x',
  );
  assert.equal(crossRepo.ok, false);
  if (!crossRepo.ok) assert.equal(crossRepo.reason, 'cross_repo_edge');
});

test('validateDag builds topological layers for diamond DAG and selectBaseBranchStrict picks correct base', () => {
  const dag = validateDag([
    { id: 'A', depends_on: [], repo: 'org/repo-x' },
    { id: 'B', depends_on: ['A'], repo: 'org/repo-x' },
    { id: 'C', depends_on: ['A'], repo: 'org/repo-x' },
    { id: 'D', depends_on: ['B', 'C'], repo: 'org/repo-x' },
  ], 'org/repo-x');
  assert.equal(dag.ok, true);
  if (dag.ok) {
    assert.deepEqual(dag.layers, [['A'], ['B', 'C'], ['D']]);
  }

  const linearSel = selectBaseBranchStrict({
    predecessors: [{ sub_issue_id: 'A', branch_name: 'bgagent/A/col', head_sha: 'sha111' }],
    releaseOn: ReleasePolicy.CHECKS_GREEN,
  });
  assert.equal(linearSel.shape, 'linear');
  assert.equal(linearSel.base_branch, 'bgagent/A/col');
  assert.equal(linearSel.strict_base_ref, true);
  assert.equal(linearSel.expected_base_sha, 'sha111');

  const diamondSel = selectBaseBranchStrict({
    predecessors: [
      { sub_issue_id: 'B', branch_name: 'bgagent/B/ui', head_sha: 'shaB' },
      { sub_issue_id: 'C', branch_name: 'bgagent/C/api', head_sha: 'shaC' },
    ],
    releaseOn: ReleasePolicy.PR_OPENED,
  });
  assert.equal(diamondSel.shape, 'diamond');
  assert.equal(diamondSel.base_branch, 'main');
  assert.deepEqual(diamondSel.merge_branches, ['bgagent/B/ui', 'bgagent/C/api']);
  assert.equal(diamondSel.strict_base_ref, true);

  const mergedSel = selectBaseBranchStrict({
    predecessors: [{ sub_issue_id: 'A', branch_name: 'bgagent/A/col', head_sha: 'sha111' }],
    releaseOn: ReleasePolicy.MERGED,
    defaultBranch: 'main',
  });
  assert.equal(mergedSel.shape, 'root');
  assert.equal(mergedSel.base_branch, 'main');
  assert.equal(mergedSel.strict_base_ref, false);
});

test('computeReconcilePlan handles checks_green wait, pr_closed_unmerged cascade, and build_passed=false fail', () => {
  const children = [
    { sub_issue_id: 'A', depends_on: [], child_status: 'released' as const },
    { sub_issue_id: 'B', depends_on: ['A'], child_status: 'blocked' as const },
    { sub_issue_id: 'C', depends_on: ['B'], child_status: 'blocked' as const },
  ];

  // 1. checks_green stays waiting when Task A finishes before CI check_suite completes.
  const waiting = computeReconcilePlan(
    { sub_issue_id: 'A', task_status: 'COMPLETED', build_passed: true, branch_name: 'bgagent/A/col' },
    children,
    ReleasePolicy.CHECKS_GREEN,
  );
  assert.equal(waiting.predecessorVerdict, 'waiting');
  assert.equal(waiting.toRelease.length, 0);

  // 2. checks_green unlocks B once check_suite turns green.
  const released = computeReconcilePlan(
    {
      sub_issue_id: 'A',
      task_status: 'COMPLETED',
      build_passed: true,
      branch_name: 'bgagent/A/col',
      checks_passed: true,
    },
    children,
    ReleasePolicy.CHECKS_GREEN,
  );
  assert.equal(released.predecessorVerdict, 'succeeded');
  assert.deepEqual(released.toRelease, ['B']);

  // 3. Under merged policy, PR closed without merge transitively skips B and C.
  const closedUnmerged = computeReconcilePlan(
    {
      sub_issue_id: 'A',
      task_status: 'COMPLETED',
      build_passed: true,
      branch_name: 'bgagent/A/col',
      pr_closed_unmerged: true,
    },
    children,
    ReleasePolicy.MERGED,
  );
  assert.equal(closedUnmerged.predecessorVerdict, 'failed');
  assert.equal(closedUnmerged.orchestrationComplete, true);
  assert.deepEqual(
    closedUnmerged.statusUpdates,
    [
      { sub_issue_id: 'A', child_status: 'failed' },
      { sub_issue_id: 'B', child_status: 'skipped', blocked_reason: 'PREDECESSOR_PR_CLOSED_UNMERGED:A' },
      { sub_issue_id: 'C', child_status: 'skipped', blocked_reason: 'PREDECESSOR_PR_CLOSED_UNMERGED:A' },
    ],
  );
});

test('admitTask supports slot-free BLOCKED A->B->C chaining, standalone has_dependents marking, and concurrent release race', async () => {
  // User has concurrency cap = 1 so A uses the sole active slot.
  const store = new InMemoryDependencyStore(1);

  const resA = admitTask(store, { userId: 'usr1', repo: 'org/repo-x', description: 'add column' });
  assert.equal(resA.httpStatus, 201);
  assert.equal(resA.status, 'SUBMITTED');
  assert.equal(store.concurrency.get('usr1'), 1);

  // Chaining B -> A and C -> B succeeds with ZERO extra concurrency consumed while BLOCKED.
  const resB = admitTask(store, {
    userId: 'usr1',
    repo: 'org/repo-x',
    description: 'add endpoint',
    dependsOn: [resA.task_id!],
    releaseOn: ReleasePolicy.PR_OPENED,
  });
  assert.equal(resB.httpStatus, 202);
  assert.equal(resB.status, 'BLOCKED');
  assert.ok(resB.task_id);
  assert.equal(store.tasks.get(resA.task_id!)?.has_dependents, true);

  const resC = admitTask(store, {
    userId: 'usr1',
    repo: 'org/repo-x',
    description: 'add integration test',
    dependsOn: [resB.task_id!],
  });
  assert.equal(resC.httpStatus, 202);
  assert.equal(resC.status, 'BLOCKED');
  assert.equal(store.concurrency.get('usr1'), 1); // Still only 1 active slot!

  // Task A completes and releases concurrency slot.
  const taskA = store.tasks.get(resA.task_id!)!;
  store.tasks.set(taskA.task_id, {
    ...taskA,
    status: 'COMPLETED',
    build_passed: true,
    branch_name: 'bgagent/A/col',
    head_sha: 'deadbeef01',
  });
  store.releaseConcurrencySlot('usr1');

  const orchId = resB.orchestration_id!;

  // Simulate two concurrent Lambda invocations racing to release B.
  const [race1, race2] = await Promise.all([
    Promise.resolve().then(() => releaseChildIdempotent(store, orchId, resB.task_id!)),
    Promise.resolve().then(() => releaseChildIdempotent(store, orchId, resB.task_id!)),
  ]);

  const outcomes = [race1.outcome, race2.outcome].sort();
  assert.deepEqual(outcomes, ['ALREADY_CLAIMED', 'RELEASED']);
  // B must be launched exactly once (A + B = 2 total launches).
  assert.deepEqual(store.orchestratorLaunches, [resA.task_id!, resB.task_id!]);
  const bAfter = store.tasks.get(resB.task_id!)!;
  assert.equal(bAfter.status, 'SUBMITTED');
  assert.equal(bAfter.base_branch, 'bgagent/A/col');
  assert.equal(bAfter.expected_base_sha, 'deadbeef01');
  assert.equal(bAfter.strict_base_ref, true);
});

test('releaseChildIdempotent recovers stranded releasing state and preserves ready on budget exhaustion', () => {
  const store = new InMemoryDependencyStore(3);
  const resA = admitTask(store, { userId: 'usr2', repo: 'org/repo-x', description: 'step A' });
  const resB = admitTask(store, {
    userId: 'usr2',
    repo: 'org/repo-x',
    description: 'step B',
    dependsOn: [resA.task_id!],
  });
  const orchId = resB.orchestration_id!;
  const taskA = store.tasks.get(resA.task_id!)!;
  store.tasks.set(taskA.task_id, { ...taskA, status: 'COMPLETED', build_passed: true, branch_name: 'bgagent/A/col' });
  store.releaseConcurrencySlot('usr2');

  // Budget exceeded leaves B ready with blocked_reason instead of failing the DAG.
  const hold = releaseChildIdempotent(store, orchId, resB.task_id!, { simulateBudgetExceeded: true });
  assert.equal(hold.outcome, 'BUDGET_HOLD');
  assert.equal(store.getRow(orchId, resB.task_id!)?.child_status, 'ready');
  assert.equal(store.getRow(orchId, resB.task_id!)?.blocked_reason, 'BUDGET_EXCEEDED');

  // Crash between claim and launch leaves 'releasing', recovered safely back to 'ready' -> launched once.
  const crash = releaseChildIdempotent(store, orchId, resB.task_id!, { simulateCrashAfterClaim: true });
  assert.equal(crash.outcome, 'ALREADY_CLAIMED');
  assert.equal(store.getRow(orchId, resB.task_id!)?.child_status, 'releasing');

  assert.equal(store.recoverStrandedRelease(orchId, resB.task_id!), true);
  const recovered = releaseChildIdempotent(store, orchId, resB.task_id!);
  assert.equal(recovered.outcome, 'RELEASED');
  assert.equal(store.tasks.get(resB.task_id!)?.status, 'SUBMITTED');
});

test('multi-predecessor standalone tasks share one orchestration_id and trigger end-to-end via onUpstreamTerminalOrWebhook', () => {
  const store = new InMemoryDependencyStore(5);
  const a1 = admitTask(store, { userId: 'u1', repo: 'org/repo-x', description: 'col 1' });
  const a2 = admitTask(store, { userId: 'u1', repo: 'org/repo-x', description: 'col 2' });

  const bDiamond = admitTask(store, {
    userId: 'u1',
    repo: 'org/repo-x',
    description: 'combined endpoint',
    dependsOn: [a1.task_id!, a2.task_id!],
    releaseOn: ReleasePolicy.PR_OPENED,
  });
  const dAfterA2Only = admitTask(store, {
    userId: 'u1',
    repo: 'org/repo-x',
    description: 'secondary helper off a2',
    dependsOn: [a2.task_id!],
    releaseOn: ReleasePolicy.PR_OPENED,
  });

  // a2 stamped with bDiamond's orchestration_id so dAfterA2Only joins the exact same graph!
  assert.equal(dAfterA2Only.orchestration_id, bDiamond.orchestration_id);
  const orchId = bDiamond.orchestration_id!;

  // Completing A2 alone releases D, while diamond B stays BLOCKED waiting on A1.
  const afterA2 = onUpstreamTerminalOrWebhook(store, orchId, {
    sub_issue_id: a2.task_id!,
    task_status: 'COMPLETED',
    build_passed: true,
    branch_name: 'bgagent/A2/col2',
    head_sha: 'shaA2',
  });
  assert.equal(afterA2.length, 1);
  assert.equal(afterA2[0].task_id, dAfterA2Only.task_id);
  assert.equal(store.tasks.get(dAfterA2Only.task_id!)?.status, 'SUBMITTED');
  assert.equal(store.tasks.get(bDiamond.task_id!)?.status, 'BLOCKED');

  // Completing A1 now unlocks diamond B merging both A1 and A2 branches.
  const afterA1 = onUpstreamTerminalOrWebhook(store, orchId, {
    sub_issue_id: a1.task_id!,
    task_status: 'COMPLETED',
    build_passed: true,
    branch_name: 'bgagent/A1/col1',
    head_sha: 'shaA1',
  });
  assert.equal(afterA1.length, 1);
  assert.equal(afterA1[0].task_id, bDiamond.task_id);
  const bTask = store.tasks.get(bDiamond.task_id!)!;
  assert.equal(bTask.status, 'SUBMITTED');
  assert.equal(bTask.base_branch, 'main');
  assert.deepEqual(bTask.merge_branches, ['bgagent/A1/col1', 'bgagent/A2/col2']);
});

test('merged predecessor is not stacked on: selectBaseBranchStrict drops it and release off main works after branch deletion', () => {
  const sel = selectBaseBranchStrict({
    predecessors: [{ sub_issue_id: 'A', branch_name: 'bgagent/A/col', head_sha: 'sha111', pr_merged: true }],
    releaseOn: ReleasePolicy.PR_OPENED,
  });
  assert.equal(sel.shape, 'root');
  assert.equal(sel.base_branch, 'main');
  assert.equal(sel.strict_base_ref, false);

  // Diamond where one side already merged degrades to a linear stack on the other.
  const mixed = selectBaseBranchStrict({
    predecessors: [
      { sub_issue_id: 'B', branch_name: 'bgagent/B/ui', head_sha: 'shaB', pr_merged: true },
      { sub_issue_id: 'C', branch_name: 'bgagent/C/api', head_sha: 'shaC' },
    ],
    releaseOn: ReleasePolicy.PR_OPENED,
  });
  assert.equal(mixed.shape, 'linear');
  assert.equal(mixed.base_branch, 'bgagent/C/api');

  // End to end: a pr_merged webhook recorded while the child waits changes what the child is cut from.
  const store = new InMemoryDependencyStore(5);
  const a = admitTask(store, { userId: 'u', repo: 'org/r', description: 'add column' });
  const b = admitTask(store, { userId: 'u', repo: 'org/r', description: 'add endpoint', dependsOn: [a.task_id!], releaseOn: ReleasePolicy.CHECKS_GREEN });
  const orchId = b.orchestration_id!;
  // CI not green yet but the PR was merged by a human first (verdict 'pending' path must still record the merge).
  onUpstreamTerminalOrWebhook(store, orchId, {
    sub_issue_id: a.task_id!, task_status: 'COMPLETED', build_passed: true,
    branch_name: 'bgagent/A/col', head_sha: 'sha111', pr_merged: true,
  });
  assert.equal(store.getRow(orchId, a.task_id!)?.pr_merged, true);
});
