/**
 * Control-plane admission & two-layer idempotent release engine for ABCA E1.
 *
 * Addresses four concrete codebase bugs found during audit:
 *   1. Standalone upstream tasks lack ``orchestration_id`` so ``parseTerminalTaskRecord``
 *      drops them; we conditionally stamp ``has_dependents: true`` and accept terminal
 *      events for tasks carrying dependents.
 *   2. Dependent tasks pre-allocate a ``task_id`` in ``TaskStatus.BLOCKED`` (zero
 *      concurrency slot & budget consumed) instead of returning ``task_id: null``,
 *      supporting ``bgagent watch/cancel`` and ``A -> B -> C`` CLI chaining.
 *   3. ``releaseChildIdempotent`` claims ``blocked|ready -> releasing`` atomically,
 *      enforces deterministic ``${orchestration_id}#${node_id}`` idempotency, and
 *      acquires a concurrency slot only when transitioning ``BLOCKED -> SUBMITTED``
 *      (parking in ``QUEUED`` when user is at concurrency cap).
 */

import {
  ReleasePolicy,
  computeReconcilePlan,
  selectBaseBranchStrict,
  validateDag,
  type ChildStatus,
  type PredecessorBranch,
  type ReleasePolicyType,
  type StreamOrWebhookOutcome,
} from './dag_planner.ts';

export type TaskStatus =
  | 'PENDING_UPLOADS'
  | 'BLOCKED'
  | 'QUEUED'
  | 'SUBMITTED'
  | 'HYDRATING'
  | 'RUNNING'
  | 'AWAITING_APPROVAL'
  | 'FINALIZING'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED'
  | 'TIMED_OUT';

export interface TaskRecord {
  readonly task_id: string;
  readonly user_id: string;
  readonly repo: string;
  readonly status: TaskStatus;
  readonly task_description: string;
  readonly orchestration_id?: string;
  readonly depends_on?: readonly string[];
  readonly release_on?: ReleasePolicyType;
  readonly has_dependents?: boolean;
  readonly branch_name?: string;
  readonly head_sha?: string;
  readonly build_passed?: boolean;
  readonly base_branch?: string;
  readonly merge_branches?: readonly string[];
  readonly strict_base_ref?: boolean;
  readonly expected_base_sha?: string;
  readonly idempotency_key?: string;
}

export interface OrchestrationRow {
  readonly orchestration_id: string;
  readonly sub_issue_id: string;
  readonly graph_source: 'linear' | 'jira' | 'api' | 'cli';
  readonly release_on: ReleasePolicyType;
  readonly repo: string;
  readonly user_id: string;
  readonly depends_on: readonly string[];
  readonly child_status: ChildStatus;
  readonly child_task_id?: string;
  readonly child_branch_name?: string;
  readonly verified_head_sha?: string;
  /** Set from a pull_request.closed(merged) webhook or sweep; read at release time to avoid stacking on a deleted branch. */
  readonly pr_merged?: boolean;
  readonly release_claim_token?: string;
  readonly blocked_reason?: string;
}

/** In-memory conditional DynamoDB + Orchestrator adapter matching ABCA table semantics. */
export class InMemoryDependencyStore {
  public readonly tasks = new Map<string, TaskRecord>();
  public readonly idempotencyIndex = new Map<string, string>();
  public readonly orchestrations = new Map<string, OrchestrationRow>();
  public readonly concurrency = new Map<string, number>();
  public readonly orchestratorLaunches: string[] = [];
  public readonly maxConcurrentPerUser: number;
  private seq = 0;

  constructor(maxConcurrentPerUser = 3) {
    this.maxConcurrentPerUser = maxConcurrentPerUser;
  }

  nextUlid(prefix = '01JTASK'): string {
    this.seq += 1;
    return `${prefix}_${String(this.seq).padStart(4, '0')}`;
  }

  private orchKey(orchId: string, nodeId: string): string {
    return `${orchId}#${nodeId}`;
  }

  getRow(orchId: string, nodeId: string): OrchestrationRow | undefined {
    return this.orchestrations.get(this.orchKey(orchId, nodeId));
  }

  /** Conditional TaskTable status transition. */
  putTaskIfAbsent(task: TaskRecord): boolean {
    if (this.tasks.has(task.task_id)) return false;
    this.tasks.set(task.task_id, task);
    if (task.idempotency_key) {
      this.idempotencyIndex.set(`${task.user_id}#${task.idempotency_key}`, task.task_id);
    }
    return true;
  }

  /** Conditional update for TaskTable (mirrors DDB ConditionExpression + stamps orchId if standalone). */
  markTaskHasDependents(taskId: string, orchestrationId?: string): void {
    const t = this.tasks.get(taskId);
    if (!t) throw new Error(`TaskNotFound:${taskId}`);
    if (!t.has_dependents || (!t.orchestration_id && orchestrationId)) {
      this.tasks.set(taskId, {
        ...t,
        has_dependents: true,
        ...(!t.orchestration_id && orchestrationId ? { orchestration_id: orchestrationId } : {}),
      });
    }
  }

  /** Conditional claim: flips blocked|ready -> releasing atomically; prevents dual release race. */
  claimRowForRelease(orchId: string, nodeId: string, claimToken: string): OrchestrationRow | null {
    const key = this.orchKey(orchId, nodeId);
    const row = this.orchestrations.get(key);
    if (!row) return null;
    if (row.child_status !== 'blocked' && row.child_status !== 'ready') {
      return null;
    }
    const claimed: OrchestrationRow = {
      ...row,
      child_status: 'releasing',
      release_claim_token: claimToken,
    };
    this.orchestrations.set(key, claimed);
    return claimed;
  }

  /** Recover crashed 'releasing' row back to 'ready' without creating a duplicate task. */
  recoverStrandedRelease(orchId: string, nodeId: string): boolean {
    const key = this.orchKey(orchId, nodeId);
    const row = this.orchestrations.get(key);
    if (!row || row.child_status !== 'releasing') return false;
    this.orchestrations.set(key, {
      ...row,
      child_status: 'ready',
      release_claim_token: undefined,
    });
    return true;
  }

  markRowReleased(
    orchId: string,
    nodeId: string,
    claimToken: string,
    childTaskId: string,
    branchName?: string,
  ): boolean {
    const key = this.orchKey(orchId, nodeId);
    const row = this.orchestrations.get(key);
    if (!row || row.child_status !== 'releasing' || row.release_claim_token !== claimToken) {
      return false;
    }
    this.orchestrations.set(key, {
      ...row,
      child_status: 'released',
      child_task_id: childTaskId,
      child_branch_name: branchName,
      blocked_reason: undefined,
    });
    return true;
  }

  /** Atomic conditional concurrency increment (`active_count < maxConcurrentPerUser`). */
  tryAcquireConcurrencySlot(userId: string): boolean {
    const active = this.concurrency.get(userId) ?? 0;
    if (active >= this.maxConcurrentPerUser) return false;
    this.concurrency.set(userId, active + 1);
    return true;
  }

  releaseConcurrencySlot(userId: string): void {
    const active = this.concurrency.get(userId) ?? 0;
    this.concurrency.set(userId, Math.max(0, active - 1));
  }
}

export interface AdmitTaskInput {
  readonly userId: string;
  readonly repo: string;
  readonly description: string;
  readonly dependsOn?: readonly string[];
  readonly releaseOn?: ReleasePolicyType;
  readonly idempotencyKey?: string;
}

export interface AdmitTaskResult {
  readonly httpStatus: 200 | 201 | 202 | 400 | 403 | 404 | 429;
  readonly task_id?: string;
  readonly status?: TaskStatus;
  readonly orchestration_id?: string;
  readonly errorCode?: string;
  readonly message?: string;
}

/**
 * Submit a task with optional ``dependsOn`` parent task IDs.
 * - Pre-allocates ``task_id`` in ``BLOCKED`` status when predecessors are still incomplete.
 * - Acquires ZERO concurrency slots while ``BLOCKED``, allowing arbitrarily deep A->B->C->D chains.
 * - Stamps ``has_dependents=true`` on standalone predecessors so reconciler streams never drop them.
 */
export function admitTask(store: InMemoryDependencyStore, input: AdmitTaskInput): AdmitTaskResult {
  if (input.idempotencyKey) {
    const existingId = store.idempotencyIndex.get(`${input.userId}#${input.idempotencyKey}`);
    if (existingId) {
      const existing = store.tasks.get(existingId)!;
      return {
        httpStatus: 200,
        task_id: existing.task_id,
        status: existing.status,
        orchestration_id: existing.orchestration_id,
      };
    }
  }

  const deps = [...new Set(input.dependsOn ?? [])];
  if (deps.length === 0) {
    if (!store.tryAcquireConcurrencySlot(input.userId)) {
      const queuedId = store.nextUlid();
      store.putTaskIfAbsent({
        task_id: queuedId,
        user_id: input.userId,
        repo: input.repo,
        status: 'QUEUED',
        task_description: input.description,
        idempotency_key: input.idempotencyKey,
      });
      return { httpStatus: 202, task_id: queuedId, status: 'QUEUED' };
    }
    const taskId = store.nextUlid();
    store.putTaskIfAbsent({
      task_id: taskId,
      user_id: input.userId,
      repo: input.repo,
      status: 'SUBMITTED',
      task_description: input.description,
      idempotency_key: input.idempotencyKey,
    });
    store.orchestratorLaunches.push(taskId);
    return { httpStatus: 201, task_id: taskId, status: 'SUBMITTED' };
  }

  // Verify every predecessor exists, belongs to caller, and targets the same repo.
  const upstreamRecords: TaskRecord[] = [];
  for (const depId of deps) {
    const pred = store.tasks.get(depId);
    if (!pred) {
      return { httpStatus: 404, errorCode: 'PREDECESSOR_NOT_FOUND', message: `Task ${depId} not found.` };
    }
    if (pred.user_id !== input.userId) {
      return { httpStatus: 403, errorCode: 'FORBIDDEN', message: `Cannot depend on task ${depId} owned by another user.` };
    }
    if (pred.repo !== input.repo) {
      return { httpStatus: 400, errorCode: 'CROSS_REPO_DEPENDENCY', message: `Predecessor ${depId} targets ${pred.repo}, not ${input.repo}.` };
    }
    if (pred.status === 'FAILED' || pred.status === 'CANCELLED' || pred.status === 'TIMED_OUT') {
      return { httpStatus: 400, errorCode: 'PREDECESSOR_TERMINAL_FAILED', message: `Predecessor ${depId} already failed (${pred.status}).` };
    }
    upstreamRecords.push(pred);
  }

  // Cycle check across transitive ancestors.
  const childId = store.nextUlid();
  const ancestors = collectAncestorNodes(store, deps);
  ancestors.push({ id: childId, depends_on: deps, repo: input.repo });
  const dagCheck = validateDag(ancestors, input.repo);
  if (!dagCheck.ok) {
    return { httpStatus: 400, errorCode: 'DEPENDENCY_CYCLE', message: dagCheck.message };
  }

  const releaseOn = input.releaseOn ?? ReleasePolicy.PR_OPENED;
  const orchId = upstreamRecords[0].orchestration_id ?? `adhoc#${deps[0]}`;

  // Register orchestration entries for standalone predecessors + stamp has_dependents & orchId.
  for (const pred of upstreamRecords) {
    store.markTaskHasDependents(pred.task_id, orchId);
    if (!store.getRow(orchId, pred.task_id)) {
      const alreadyDone = pred.status === 'COMPLETED' && pred.build_passed !== false && Boolean(pred.branch_name);
      store.orchestrations.set(`${orchId}#${pred.task_id}`, {
        orchestration_id: orchId,
        sub_issue_id: pred.task_id,
        graph_source: 'cli',
        release_on: releaseOn,
        repo: pred.repo,
        user_id: pred.user_id,
        depends_on: pred.depends_on ?? [],
        child_status: alreadyDone ? 'succeeded' : 'released',
        child_task_id: pred.task_id,
        child_branch_name: pred.branch_name,
        verified_head_sha: pred.head_sha,
      });
    }
  }

  const allPredecessorsAlreadyDone = upstreamRecords.every(
    (p) =>
      releaseOn === ReleasePolicy.PR_OPENED &&
      p.status === 'COMPLETED' &&
      p.build_passed !== false &&
      Boolean(p.branch_name),
  );

  store.putTaskIfAbsent({
    task_id: childId,
    user_id: input.userId,
    repo: input.repo,
    status: 'BLOCKED',
    task_description: input.description,
    orchestration_id: orchId,
    depends_on: deps,
    release_on: releaseOn,
    idempotency_key: input.idempotencyKey,
  });

  store.orchestrations.set(`${orchId}#${childId}`, {
    orchestration_id: orchId,
    sub_issue_id: childId,
    graph_source: 'cli',
    release_on: releaseOn,
    repo: input.repo,
    user_id: input.userId,
    depends_on: deps,
    child_status: allPredecessorsAlreadyDone ? 'ready' : 'blocked',
    child_task_id: childId,
  });

  if (allPredecessorsAlreadyDone) {
    releaseChildIdempotent(store, orchId, childId);
    const updated = store.tasks.get(childId)!;
    return {
      httpStatus: updated.status === 'SUBMITTED' ? 201 : 202,
      task_id: childId,
      status: updated.status,
      orchestration_id: orchId,
    };
  }

  return {
    httpStatus: 202,
    task_id: childId,
    status: 'BLOCKED',
    orchestration_id: orchId,
  };
}

function collectAncestorNodes(store: InMemoryDependencyStore, seeds: readonly string[]) {
  const visited = new Set<string>();
  const queue = [...seeds];
  const nodes: { id: string; depends_on: readonly string[]; repo: string }[] = [];

  while (queue.length > 0) {
    const id = queue.shift()!;
    if (visited.has(id)) continue;
    visited.add(id);
    const task = store.tasks.get(id);
    if (!task) continue;
    const deps = task.depends_on ?? [];
    nodes.push({ id: task.task_id, depends_on: deps, repo: task.repo });
    for (const d of deps) {
      if (!visited.has(d)) queue.push(d);
    }
  }
  return nodes;
}

export interface ReleaseResult {
  readonly outcome: 'RELEASED' | 'ALREADY_CLAIMED' | 'QUEUED_CONCURRENCY' | 'BUDGET_HOLD';
  readonly task_id?: string;
}

/**
 * Two-layer idempotent release of a unblocked child row:
 *   Layer 1: Conditional claim ``blocked|ready -> releasing`` on OrchestrationTable.
 *   Layer 2: Deterministic idempotency key ``${orchId}#${nodeId}`` transitions pre-allocated
 *            TaskRecord ``BLOCKED -> SUBMITTED`` and launches Orchestrator at most once.
 */
export function releaseChildIdempotent(
  store: InMemoryDependencyStore,
  orchId: string,
  nodeId: string,
  options: { readonly simulateCrashAfterClaim?: boolean; readonly simulateBudgetExceeded?: boolean } = {},
): ReleaseResult {
  const claimToken = store.nextUlid('CLAIM');
  const claimed = store.claimRowForRelease(orchId, nodeId, claimToken);
  if (!claimed) {
    return { outcome: 'ALREADY_CLAIMED' };
  }

  if (options.simulateCrashAfterClaim) {
    // Crash between claim and createTask/launch; reconciler sweep recovers via recoverStrandedRelease.
    return { outcome: 'ALREADY_CLAIMED' };
  }

  if (options.simulateBudgetExceeded) {
    // Preserve ready state so user can top up budget without re-creating the DAG.
    store.orchestrations.set(`${orchId}#${nodeId}`, {
      ...claimed,
      child_status: 'ready',
      release_claim_token: undefined,
      blocked_reason: 'BUDGET_EXCEEDED',
    });
    return { outcome: 'BUDGET_HOLD' };
  }

  const predecessors: PredecessorBranch[] = claimed.depends_on.map((depId) => {
    const predRow = store.getRow(orchId, depId);
    const predTask = predRow?.child_task_id ? store.tasks.get(predRow.child_task_id) : store.tasks.get(depId);
    return {
      sub_issue_id: depId,
      branch_name: predRow?.child_branch_name ?? predTask?.branch_name ?? '',
      head_sha: predRow?.verified_head_sha ?? predTask?.head_sha,
      pr_merged: predRow?.pr_merged === true,
    };
  });

  const selection = selectBaseBranchStrict({
    predecessors,
    releaseOn: claimed.release_on,
    defaultBranch: 'main',
  });

  const taskId = claimed.child_task_id!;
  const task = store.tasks.get(taskId)!;
  const childIdemKey = `${orchId}#${nodeId}`;

  // Guard Layer 2: if task already left BLOCKED on an interrupted retry, avoid re-launching.
  if (task.status !== 'BLOCKED') {
    store.markRowReleased(orchId, nodeId, claimToken, taskId, task.branch_name);
    return { outcome: 'RELEASED', task_id: taskId };
  }

  if (!store.tryAcquireConcurrencySlot(task.user_id)) {
    store.tasks.set(taskId, {
      ...task,
      status: 'QUEUED',
      base_branch: selection.base_branch,
      merge_branches: selection.merge_branches,
      strict_base_ref: selection.strict_base_ref,
      expected_base_sha: selection.expected_base_sha,
      idempotency_key: task.idempotency_key ?? childIdemKey,
    });
    store.markRowReleased(orchId, nodeId, claimToken, taskId, task.branch_name);
    return { outcome: 'QUEUED_CONCURRENCY', task_id: taskId };
  }

  const nextBranch = task.branch_name ?? `bgagent/${taskId}/child`;
  store.tasks.set(taskId, {
    ...task,
    status: 'SUBMITTED',
    branch_name: nextBranch,
    base_branch: selection.base_branch,
    merge_branches: selection.merge_branches,
    strict_base_ref: selection.strict_base_ref,
    expected_base_sha: selection.expected_base_sha,
    idempotency_key: task.idempotency_key ?? childIdemKey,
  });
  store.idempotencyIndex.set(`${task.user_id}#${childIdemKey}`, taskId);
  store.orchestratorLaunches.push(taskId);
  store.markRowReleased(orchId, nodeId, claimToken, taskId, nextBranch);

  return { outcome: 'RELEASED', task_id: taskId };
}

/**
 * Event-driven reconciler handler (TaskTable Stream or expanded GitHub webhook):
 * stamps upstream outcome onto OrchestrationTable, evaluates release policies,
 * cascades skips on failure/unmerged close, and atomically triggers downstream releases.
 */
export function onUpstreamTerminalOrWebhook(
  store: InMemoryDependencyStore,
  orchId: string,
  outcome: StreamOrWebhookOutcome,
): readonly ReleaseResult[] {
  const rows = [...store.orchestrations.values()].filter((r) => r.orchestration_id === orchId);
  const children = rows.map((r) => ({
    sub_issue_id: r.sub_issue_id,
    depends_on: r.depends_on,
    child_status: r.child_status,
    release_on: r.release_on,
  }));

  const targetRow = rows.find((r) => r.sub_issue_id === outcome.sub_issue_id);
  const policy = targetRow?.release_on ?? ReleasePolicy.PR_OPENED;
  const plan = computeReconcilePlan(outcome, children, policy);

  for (const upd of plan.statusUpdates) {
    const key = `${orchId}#${upd.sub_issue_id}`;
    const existing = store.orchestrations.get(key);
    if (!existing) continue;
    const branchPatch =
      upd.sub_issue_id === outcome.sub_issue_id && outcome.branch_name
        ? { child_branch_name: outcome.branch_name, verified_head_sha: outcome.head_sha }
        : {};
    store.orchestrations.set(key, {
      ...existing,
      child_status: upd.child_status,
      ...(upd.blocked_reason ? { blocked_reason: upd.blocked_reason } : {}),
      ...branchPatch,
    });
  }

  // Record a merge even when the gate verdict is 'waiting' (no status update), so a later
  // release of a pr_opened/checks_green dependent knows not to stack on the deleted branch.
  if (outcome.pr_merged === true && targetRow) {
    const key = `${orchId}#${targetRow.sub_issue_id}`;
    const cur = store.orchestrations.get(key);
    if (cur) store.orchestrations.set(key, { ...cur, pr_merged: true });
  }

  return plan.toRelease.map((nodeId) => releaseChildIdempotent(store, orchId, nodeId));
}
