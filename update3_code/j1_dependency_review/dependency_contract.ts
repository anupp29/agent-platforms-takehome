/**
 * Update 3 (J1): Reference comparison between the flawed AI-proposed
 * 1-minute full-table scanner and ABCA's hardened GSI/stream-driven dependency engine.
 */

export type TaskStatus =
  | 'BLOCKED'
  | 'QUEUED'
  | 'SUBMITTED'
  | 'RUNNING'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED';

export type ReleasePolicyType = 'pr_opened' | 'checks_green' | 'merged';
export type PrState = 'open' | 'closed' | 'merged' | 'not_found';

export interface TaskRow {
  readonly task_id: string;
  readonly user_id: string;
  readonly repo: string;
  status: TaskStatus;
  readonly depends_on: readonly string[];
  readonly release_on: ReleasePolicyType;
  orchestration_id?: string;
  has_dependents?: boolean;
  branch_name?: string;
  head_sha?: string;
  base_branch?: string;
  expected_base_sha?: string;
  build_passed?: boolean;
  pr_state?: PrState;
  checks_passed?: boolean;
  idempotency_key?: string;
}

export interface OrchestrationRow {
  readonly orchestration_id: string;
  readonly node_id: string;
  readonly child_task_id: string;
  readonly depends_on: readonly string[];
  readonly release_on: ReleasePolicyType;
  child_status: 'blocked' | 'ready' | 'releasing' | 'released' | 'skipped' | 'succeeded' | 'failed';
  release_claim_token?: string;
  verified_head_sha?: string;
  blocked_reason?: string;
}

export interface InstrumentedLaunch {
  readonly task_id: string;
  readonly base_branch?: string;
  readonly expected_base_sha?: string;
  readonly launched_by: string;
}

/**
 * Instrumented store exposing exact DynamoDB-style read amplification metrics
 * (`scanTableCalls`, `itemsExamined`) so tests can reject full-table scans directly.
 */
export class InstrumentedTaskStore {
  readonly tasks = new Map<string, TaskRow>();
  readonly orchestrations = new Map<string, OrchestrationRow>();
  readonly childByTaskId = new Map<string, OrchestrationRow>();
  readonly dependentsByParent = new Map<string, OrchestrationRow[]>();
  readonly idempotencyLaunched = new Set<string>();
  readonly launches: InstrumentedLaunch[] = [];

  scanTableCalls = 0;
  itemsExamined = 0;
  private seq = 0;

  seedHistoricalCompletedTasks(count: number, repo = 'org/repo-x'): void {
    for (let i = 0; i < count; i++) {
      const id = `HIST_${String(i).padStart(5, '0')}`;
      this.tasks.set(id, {
        task_id: id,
        user_id: 'usr_hist',
        repo,
        status: 'COMPLETED',
        depends_on: [],
        release_on: 'pr_opened',
        branch_name: `bgagent/${id}/old`,
        head_sha: `sha_hist_${i}`,
        build_passed: true,
        pr_state: 'merged',
        checks_passed: true,
      });
    }
  }

  /** Simulates an unindexed DynamoDB ScanCommand reading every item in TaskTable. */
  scanAllTasks(): TaskRow[] {
    this.scanTableCalls += 1;
    const all = [...this.tasks.values()];
    this.itemsExamined += all.length;
    return all;
  }

  /** Simulates O(dependents) sparse index lookup via ChildTaskIndex / parent adjacency. */
  queryDependentsByParentTask(parentTaskId: string): OrchestrationRow[] {
    const rows = this.dependentsByParent.get(parentTaskId) ?? [];
    this.itemsExamined += rows.length;
    return rows;
  }

  claimForRelease(orchId: string, nodeId: string): { token: string; row: OrchestrationRow } | null {
    const key = `${orchId}#${nodeId}`;
    const row = this.orchestrations.get(key);
    if (!row || (row.child_status !== 'blocked' && row.child_status !== 'ready')) {
      return null;
    }
    const token = `CLAIM_${++this.seq}`;
    const updated: OrchestrationRow = {
      ...row,
      child_status: 'releasing',
      release_claim_token: token,
    };
    this.orchestrations.set(key, updated);
    return { token, row: updated };
  }

  finishRelease(
    orchId: string,
    nodeId: string,
    token: string,
    baseBranch: string,
    expectedBaseSha?: string,
  ): boolean {
    const key = `${orchId}#${nodeId}`;
    const row = this.orchestrations.get(key);
    if (!row || row.child_status !== 'releasing' || row.release_claim_token !== token) {
      return false;
    }
    const idemKey = `${orchId}#${nodeId}`;
    if (this.idempotencyLaunched.has(idemKey)) {
      return false;
    }
    this.idempotencyLaunched.add(idemKey);

    const task = this.tasks.get(row.child_task_id)!;
    if (task.status !== 'BLOCKED') {
      return false;
    }
    task.status = 'SUBMITTED';
    task.base_branch = baseBranch;
    task.expected_base_sha = expectedBaseSha;
    task.idempotency_key = idemKey;

    this.orchestrations.set(key, {
      ...row,
      child_status: 'released',
      release_claim_token: undefined,
    });
    this.launches.push({
      task_id: task.task_id,
      base_branch: baseBranch,
      expected_base_sha: expectedBaseSha,
      launched_by: 'HardenedDependencyEngine',
    });
    return true;
  }
}

/**
 * The flawed AI proposal from J1:
 *   "Add a depends_on list to each task. Run a scheduled function every minute that scans
 *    all tasks and starts any whose dependencies are COMPLETED."
 * Reproduces all three failure classes: O(N) full scans, concurrent double-starts, and
 * ignoring unmerged PRs / failing checks / failed upstream tasks.
 */
export async function runFlawedMinuteScanner(
  store: InstrumentedTaskStore,
  workerLabel: string,
  yieldBetweenReadAndWrite = false,
): Promise<string[]> {
  const started: string[] = [];
  const all = store.scanAllTasks();
  const byId = new Map(all.map((t) => [t.task_id, t]));

  const eligible: TaskRow[] = [];
  for (const task of all) {
    if (task.status !== 'BLOCKED' || task.depends_on.length === 0) continue;
    const ready = task.depends_on.every((depId) => byId.get(depId)?.status === 'COMPLETED');
    if (ready) eligible.push(task);
  }

  if (yieldBetweenReadAndWrite) {
    // Simulates overlapping cron execution / Lambda async latency between scan & update.
    await Promise.resolve();
  }

  for (const task of eligible) {
    task.status = 'SUBMITTED';
    task.base_branch = 'main'; // Never propagates predecessor branch or expected SHA!
    store.launches.push({
      task_id: task.task_id,
      base_branch: 'main',
      launched_by: workerLabel,
    });
    started.push(task.task_id);
  }
  return started;
}

/** Validates DAG edges synchronously (Kahn's algorithm) before intake persistence. */
export function hasDependencyCycle(nodes: readonly { id: string; depends_on: readonly string[] }[]): boolean {
  const inDegree = new Map<string, number>();
  const children = new Map<string, string[]>();
  for (const n of nodes) {
    inDegree.set(n.id, 0);
    children.set(n.id, []);
  }
  for (const n of nodes) {
    for (const dep of n.depends_on) {
      if (!inDegree.has(dep)) continue;
      inDegree.set(n.id, (inDegree.get(n.id) ?? 0) + 1);
      children.get(dep)!.push(n.id);
    }
  }
  const q = [...inDegree.entries()].filter(([, d]) => d === 0).map(([k]) => k);
  let visited = 0;
  while (q.length > 0) {
    const cur = q.shift()!;
    visited++;
    for (const next of children.get(cur) ?? []) {
      const rem = (inDegree.get(next) ?? 0) - 1;
      inDegree.set(next, rem);
      if (rem === 0) q.push(next);
    }
  }
  return visited !== nodes.length;
}

/**
 * Hardened ABCA Dependency Engine:
 * - Zero scans (`O(dependents)` via `ChildTaskIndex` / stream & GitHub webhook events)
 * - Atomic claim-first conditional lock (`blocked|ready -> releasing`) + idempotency key
 * - Explicit `pr_opened` / `checks_green` / `merged` gate with branch stacking & fail cascade
 */
export async function onParentEventHardened(
  store: InstrumentedTaskStore,
  parentTaskId: string,
  yieldBeforeClaim = false,
): Promise<{ released: string[]; skipped: string[]; stillBlocked: string[] }> {
  const parent = store.tasks.get(parentTaskId);
  if (!parent) return { released: [], skipped: [], stillBlocked: [] };

  const dependents = store.queryDependentsByParentTask(parentTaskId);
  const released: string[] = [];
  const skipped: string[] = [];
  const stillBlocked: string[] = [];

  if (yieldBeforeClaim) {
    await Promise.resolve();
  }

  for (const depRow of dependents) {
    const childTask = store.tasks.get(depRow.child_task_id);
    if (!childTask) continue;

    // 1. Upstream failed, cancelled, or closed without merging -> cascade skipped.
    const unmergedClosed =
      parent.status === 'COMPLETED' && (parent.pr_state === 'closed' || parent.pr_state === 'not_found');
    if (parent.status === 'FAILED' || parent.status === 'CANCELLED' || unmergedClosed) {
      if (depRow.child_status === 'blocked' || depRow.child_status === 'ready') {
        store.orchestrations.set(`${depRow.orchestration_id}#${depRow.node_id}`, {
          ...depRow,
          child_status: 'skipped',
          blocked_reason: unmergedClosed
            ? `PREDECESSOR_PR_CLOSED_UNMERGED:${parentTaskId}`
            : `PREDECESSOR_FAILED:${parentTaskId}`,
        });
        childTask.status = 'CANCELLED';
        skipped.push(childTask.task_id);
      }
      continue;
    }

    // 2. Evaluate explicit release_on gate across COMPLETED vs PR merge/checks state.
    if (parent.status !== 'COMPLETED' || parent.build_passed === false) {
      stillBlocked.push(childTask.task_id);
      continue;
    }

    let gateSatisfied = false;
    let targetBaseBranch = parent.branch_name ?? 'main';
    let targetBaseSha: string | undefined = parent.head_sha;

    if (depRow.release_on === 'pr_opened') {
      gateSatisfied = parent.pr_state === 'open' || parent.pr_state === 'merged';
    } else if (depRow.release_on === 'checks_green') {
      gateSatisfied =
        Boolean(parent.checks_passed) && (parent.pr_state === 'open' || parent.pr_state === 'merged');
    } else if (depRow.release_on === 'merged') {
      gateSatisfied = parent.pr_state === 'merged';
      targetBaseBranch = 'main';
      targetBaseSha = undefined;
    }

    if (!gateSatisfied) {
      stillBlocked.push(childTask.task_id);
      continue;
    }

    // 3. Atomic claim-first conditional lock preventing double-starts under concurrent events.
    const claim = store.claimForRelease(depRow.orchestration_id, depRow.node_id);
    if (!claim) continue;
    if (
      store.finishRelease(
        depRow.orchestration_id,
        depRow.node_id,
        claim.token,
        targetBaseBranch,
        targetBaseSha,
      )
    ) {
      released.push(childTask.task_id);
    }
  }

  return { released, skipped, stillBlocked };
}
