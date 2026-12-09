/**
 * Differential tests against the REAL ABCA modules (pure functions, no AWS needed).
 *
 * Run with ABCA_REPO pointing at a checkout of aws-samples/sample-autonomous-cloud-coding-agents:
 *   ABCA_REPO=/path/to/sample-autonomous-cloud-coding-agents node --experimental-strip-types --test e1_dependencies/e1_vs_real_abca.test.ts
 * Without ABCA_REPO these tests are skipped (the other suites are self-contained).
 *
 * Purpose: prove the E1 generalisation does not change behaviour of the existing Linear/Jira path
 * (same layers, same skips, same base-branch shape) and only adds what E1 claims to add.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

import { computeReconcilePlan as ourPlan, selectBaseBranchStrict, validateDag as ourValidate } from './dag_planner.ts';

const ABCA = process.env.ABCA_REPO;
const skip = ABCA ? false : 'set ABCA_REPO to a checkout of sample-autonomous-cloud-coding-agents';

async function real(file: string): Promise<any> {
  const p = path.join(ABCA!, 'cdk/src/handlers/shared', file);
  return import(pathToFileURL(p).href);
}

const GRAPHS: Record<string, { id: string; depends_on: string[] }[]> = {
  chain: [{ id: 'A', depends_on: [] }, { id: 'B', depends_on: ['A'] }, { id: 'C', depends_on: ['B'] }],
  diamond: [
    { id: 'A', depends_on: [] }, { id: 'B', depends_on: ['A'] },
    { id: 'C', depends_on: ['A'] }, { id: 'D', depends_on: ['B', 'C'] },
  ],
};

test('real validateDag and ours agree on layers for valid graphs', { skip }, async () => {
  const { validateDag } = await real('orchestration-dag.ts');
  for (const [name, g] of Object.entries(GRAPHS)) {
    const a = validateDag(g);
    const b = ourValidate(g);
    assert.equal(a.ok, true, name);
    assert.equal(b.ok, true, name);
    assert.deepEqual((b as any).layers, (a as any).layers, name);
  }
});

test('real validateDag and ours agree on cycle / dangling / duplicate rejections', { skip }, async () => {
  const { validateDag } = await real('orchestration-dag.ts');
  const bad: Record<string, { id: string; depends_on: string[] }[]> = {
    cycle: [{ id: 'A', depends_on: ['B'] }, { id: 'B', depends_on: ['A'] }],
    dangling: [{ id: 'A', depends_on: ['Z'] }],
    duplicate: [{ id: 'A', depends_on: [] }, { id: 'A', depends_on: [] }],
  };
  for (const [name, g] of Object.entries(bad)) {
    const a = validateDag(g);
    const b = ourValidate(g);
    assert.equal(a.ok, false, name);
    assert.equal(b.ok, false, name);
    assert.equal((b as any).reason, (a as any).reason, name);
    assert.deepEqual((b as any).offendingIds, (a as any).offendingIds, name);
  }
});

test('real computeReconcilePlan and ours release / skip the same nodes (pr_opened default)', { skip }, async () => {
  const { computeReconcilePlan } = await real('orchestration-reconcile.ts');
  const children = [
    { sub_issue_id: 'A', depends_on: [], child_status: 'released' as const },
    { sub_issue_id: 'B', depends_on: ['A'], child_status: 'blocked' as const },
    { sub_issue_id: 'C', depends_on: ['A'], child_status: 'blocked' as const },
    { sub_issue_id: 'D', depends_on: ['B', 'C'], child_status: 'blocked' as const },
  ];

  const okReal = computeReconcilePlan({ sub_issue_id: 'A', status: 'COMPLETED', build_passed: true }, children);
  const okOurs = ourPlan({ sub_issue_id: 'A', task_status: 'COMPLETED', build_passed: true, branch_name: 'bgagent/A/x' }, children);
  assert.deepEqual([...okOurs.toRelease].sort(), [...okReal.toRelease].sort()); // B and C, not D

  for (const status of ['FAILED', 'CANCELLED', 'TIMED_OUT'] as const) {
    const r = computeReconcilePlan({ sub_issue_id: 'A', status }, children);
    const o = ourPlan({ sub_issue_id: 'A', task_status: status }, children);
    const skipped = (u: any[]) => u.filter((x) => x.child_status === 'skipped').map((x) => x.sub_issue_id).sort();
    assert.deepEqual(skipped([...o.statusUpdates]), skipped(r.updates ?? r.statusUpdates), status);
  }

  // COMPLETED with build_passed=false is a failure in both.
  const rb = computeReconcilePlan({ sub_issue_id: 'A', status: 'COMPLETED', build_passed: false }, children);
  const ob = ourPlan({ sub_issue_id: 'A', task_status: 'COMPLETED', build_passed: false, branch_name: 'b' }, children);
  assert.equal(rb.toRelease.length, 0);
  assert.equal(ob.toRelease.length, 0);
});

test('real selectBaseBranch and selectBaseBranchStrict pick the same base and merge list', { skip }, async () => {
  const { selectBaseBranch } = await real('orchestration-base-branch.ts');
  const cases = [
    [],
    [{ sub_issue_id: 'A', branch_name: 'bgagent/A/x' }],
    [{ sub_issue_id: 'B', branch_name: 'bgagent/B/y' }, { sub_issue_id: 'C', branch_name: 'bgagent/C/z' }],
  ];
  for (const preds of cases) {
    const r = selectBaseBranch({ predecessors: preds });
    const o = selectBaseBranchStrict({ predecessors: preds as any, releaseOn: 'pr_opened' });
    assert.equal(o.base_branch, r.base_branch);
    assert.deepEqual([...o.merge_branches], [...r.merge_branches]);
    assert.equal(o.shape, r.shape);
  }
});

test('KNOWN DIVERGENCE (intentional): pr_opened gate here requires a branch; real gate does not', { skip }, async () => {
  // Real: COMPLETED && build_passed !== false is success, even for a task that opened no branch/PR.
  // Ours: such a predecessor FAILS the pr_opened gate, because a dependent cannot stack on nothing.
  // This is a behaviour change to call out in review, not an accident.
  const { computeReconcilePlan } = await real('orchestration-reconcile.ts');
  const kids = [
    { sub_issue_id: 'A', depends_on: [], child_status: 'released' as const },
    { sub_issue_id: 'B', depends_on: ['A'], child_status: 'blocked' as const },
  ];
  const r = computeReconcilePlan({ sub_issue_id: 'A', status: 'COMPLETED', build_passed: true }, kids);
  const o = ourPlan({ sub_issue_id: 'A', task_status: 'COMPLETED', build_passed: true }, kids);
  assert.deepEqual([...r.toRelease], ['B']);
  assert.deepEqual([...o.toRelease], []);
});
