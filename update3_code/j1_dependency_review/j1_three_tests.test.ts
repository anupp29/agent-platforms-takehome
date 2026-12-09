/**
 * Update 3 (J1): The 3 concrete tests required before trusting a task-dependency solution.
 * Each test first reproduces the failure on the naive 1-minute scanner AI proposal, then
 * asserts the hardened GSI/stream + claim-first + semantic-gate engine satisfies the contract.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  InstrumentedTaskStore,
  hasDependencyCycle,
  onParentEventHardened,
  runFlawedMinuteScanner,
  type OrchestrationRow,
} from './dependency_contract.ts';

function seedPair(releaseOn: 'pr_opened' | 'checks_green' | 'merged', store: InstrumentedTaskStore): void {
  store.tasks.set('TASK_A', {
    task_id: 'TASK_A',
    user_id: 'usr_alice',
    repo: 'org/repo-x',
    status: 'RUNNING',
    depends_on: [],
    release_on: 'pr_opened',
    orchestration_id: 'adhoc#TASK_A',
    has_dependents: true,
    branch_name: 'bgagent/TASK_A/add-col',
    head_sha: 'sha_col_001',
    build_passed: true,
    pr_state: 'open',
    checks_passed: false,
  });

  store.tasks.set('TASK_B', {
    task_id: 'TASK_B',
    user_id: 'usr_alice',
    repo: 'org/repo-x',
    status: 'BLOCKED',
    depends_on: ['TASK_A'],
    release_on: releaseOn,
    orchestration_id: 'adhoc#TASK_A',
  });

  const rowB: OrchestrationRow = {
    orchestration_id: 'adhoc#TASK_A',
    node_id: 'TASK_B',
    child_task_id: 'TASK_B',
    depends_on: ['TASK_A'],
    release_on: releaseOn,
    child_status: 'blocked',
  };
  store.orchestrations.set('adhoc#TASK_A#TASK_B', rowB);
  store.dependentsByParent.set('TASK_A', [rowB]);
}

test('Test 1 (Scale & Index Discipline): 5,000+ historical tasks must NOT trigger full-table scans', async () => {
  const naiveStore = new InstrumentedTaskStore();
  naiveStore.seedHistoricalCompletedTasks(5_000);
  seedPair('pr_opened', naiveStore);
  naiveStore.tasks.get('TASK_A')!.status = 'COMPLETED';

  await runFlawedMinuteScanner(naiveStore, 'minute_scan_tick');
  assert.equal(naiveStore.scanTableCalls, 1, 'Naive AI solution runs ScanCommand every minute');
  assert.equal(naiveStore.itemsExamined, 5_002, 'Naive scan reads every unrelated 90-day task');

  const hardenedStore = new InstrumentedTaskStore();
  hardenedStore.seedHistoricalCompletedTasks(5_000);
  seedPair('pr_opened', hardenedStore);
  hardenedStore.tasks.get('TASK_A')!.status = 'COMPLETED';

  const res = await onParentEventHardened(hardenedStore, 'TASK_A');
  assert.deepEqual(res.released, ['TASK_B']);
  assert.equal(hardenedStore.scanTableCalls, 0, 'Hardened engine uses zero full-table scans');
  assert.equal(hardenedStore.itemsExamined, 1, 'Reads O(dependents) via indexed lookup only');
});

test('Test 2 (Concurrency & Double-Start Race): overlapping triggers start Task B at most once', async () => {
  const naiveStore = new InstrumentedTaskStore();
  seedPair('pr_opened', naiveStore);
  naiveStore.tasks.get('TASK_A')!.status = 'COMPLETED';

  // Two overlapping 1-minute scans read TASK_B before either writes SUBMITTED.
  await Promise.all([
    runFlawedMinuteScanner(naiveStore, 'scan_tick_1', true),
    runFlawedMinuteScanner(naiveStore, 'scan_tick_2', true),
  ]);
  assert.equal(naiveStore.launches.length, 2, 'Naive scanner double-launches TASK_B across ticks');

  const hardenedStore = new InstrumentedTaskStore();
  seedPair('pr_opened', hardenedStore);
  hardenedStore.tasks.get('TASK_A')!.status = 'COMPLETED';

  await Promise.all([
    onParentEventHardened(hardenedStore, 'TASK_A', true),
    onParentEventHardened(hardenedStore, 'TASK_A', true),
  ]);
  assert.equal(hardenedStore.launches.length, 1, 'Claim-first atomic lock guarantees exactly one launch');
  assert.equal(hardenedStore.tasks.get('TASK_B')!.idempotency_key, 'adhoc#TASK_A#TASK_B');
});

test('Test 3 (COMPLETED Semantics, Branch Base, Failure Cascade & Cycle Guard)', async () => {
  // 3a. Naive scanner starts B on `main` as soon as A writes COMPLETED with an unmerged PR.
  const naiveStore = new InstrumentedTaskStore();
  seedPair('merged', naiveStore);
  const naiveA = naiveStore.tasks.get('TASK_A')!;
  naiveA.status = 'COMPLETED';
  naiveA.pr_state = 'open';
  await runFlawedMinuteScanner(naiveStore, 'scan_premature');
  assert.equal(naiveStore.launches[0]?.base_branch, 'main', 'Naive AI starts B off main before merge!');

  // 3b. Hardened engine honors release_on='checks_green' & stacks B on A's branch + SHA.
  const greenStore = new InstrumentedTaskStore();
  seedPair('checks_green', greenStore);
  const greenA = greenStore.tasks.get('TASK_A')!;
  greenA.status = 'COMPLETED';
  greenA.pr_state = 'open';
  greenA.checks_passed = false;

  const beforeGreen = await onParentEventHardened(greenStore, 'TASK_A');
  assert.deepEqual(beforeGreen.stillBlocked, ['TASK_B'], 'Must block while CI checks are still failing');
  assert.equal(greenStore.launches.length, 0);

  greenA.checks_passed = true;
  const afterGreen = await onParentEventHardened(greenStore, 'TASK_A');
  assert.deepEqual(afterGreen.released, ['TASK_B']);
  assert.equal(greenStore.launches[0].base_branch, 'bgagent/TASK_A/add-col');
  assert.equal(greenStore.launches[0].expected_base_sha, 'sha_col_001');

  // 3c. Hardened engine holds release_on='merged' on open PR, cascades closed-unmerged, rejects cycles.
  const mergeStore = new InstrumentedTaskStore();
  seedPair('merged', mergeStore);
  const mergeA = mergeStore.tasks.get('TASK_A')!;
  mergeA.status = 'COMPLETED';
  mergeA.pr_state = 'open';

  const whileOpen = await onParentEventHardened(mergeStore, 'TASK_A');
  assert.deepEqual(whileOpen.stillBlocked, ['TASK_B'], 'PR open is not merged');

  mergeA.pr_state = 'closed';
  const whenClosedUnmerged = await onParentEventHardened(mergeStore, 'TASK_A');
  assert.deepEqual(whenClosedUnmerged.skipped, ['TASK_B'], 'Closed-unmerged cascades terminal skip');
  assert.equal(mergeStore.tasks.get('TASK_B')!.status, 'CANCELLED');

  assert.equal(
    hasDependencyCycle([
      { id: 'A', depends_on: ['B'] },
      { id: 'B', depends_on: ['A'] },
    ]),
    true,
    'Mutual cycle A <-> B must be rejected synchronously at intake',
  );
});
