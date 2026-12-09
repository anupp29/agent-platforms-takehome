/**
 * Generalized DAG planner & release-policy evaluator for ABCA E1.
 *
 * Extends ``cdk/src/handlers/shared/orchestration-dag.ts``,
 * ``orchestration-reconcile.ts``, and ``orchestration-base-branch.ts``
 * from Linear-only sub-issues to arbitrary API / CLI / Jira / Linear tasks.
 */

export const ReleasePolicy = {
  PR_OPENED: 'pr_opened',
  CHECKS_GREEN: 'checks_green',
  MERGED: 'merged',
} as const;

export type ReleasePolicyType = (typeof ReleasePolicy)[keyof typeof ReleasePolicy];

export type ChildStatus =
  | 'ready'
  | 'blocked'
  | 'releasing'
  | 'released'
  | 'succeeded'
  | 'failed'
  | 'skipped';

export interface DagNode {
  readonly id: string;
  readonly depends_on: readonly string[];
  readonly repo?: string;
  readonly release_on?: ReleasePolicyType;
}

export type DagRejectionReason = 'cycle' | 'dangling_edge' | 'duplicate_id' | 'cross_repo_edge';

export interface DagValidationOk {
  readonly ok: true;
  readonly layers: readonly (readonly string[])[];
}

export interface DagValidationError {
  readonly ok: false;
  readonly reason: DagRejectionReason;
  readonly offendingIds: readonly string[];
  readonly message: string;
}

export type DagValidationResult = DagValidationOk | DagValidationError;

/** Validate an explicit batch DAG via Kahn's algorithm (cycles, dangling edges, duplicates, repo boundaries). */
export function validateDag(nodes: readonly DagNode[], expectedRepo?: string): DagValidationResult {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  const byId = new Map<string, DagNode>();

  for (const node of nodes) {
    if (seen.has(node.id)) duplicates.add(node.id);
    seen.add(node.id);
    byId.set(node.id, node);
  }
  if (duplicates.size > 0) {
    const ids = [...duplicates].sort();
    return {
      ok: false,
      reason: 'duplicate_id',
      offendingIds: ids,
      message: `Duplicate node id(s) in dependency graph: ${ids.join(', ')}.`,
    };
  }

  if (expectedRepo) {
    const mismatched = nodes.filter((n) => n.repo && n.repo !== expectedRepo).map((n) => n.id).sort();
    if (mismatched.length > 0) {
      return {
        ok: false,
        reason: 'cross_repo_edge',
        offendingIds: mismatched,
        message: `Node(s) [${mismatched.join(', ')}] target a different repository than '${expectedRepo}'.`,
      };
    }
  }

  // offendingIds = nodes CARRYING a dangling edge (matches cdk/.../orchestration-dag.ts);
  // the missing targets are reported in the message only.
  const dangling = new Set<string>();
  const missingTargets = new Set<string>();
  const dependents = new Map<string, string[]>();
  const inDegree = new Map<string, number>();

  for (const n of nodes) {
    inDegree.set(n.id, 0);
    dependents.set(n.id, []);
  }

  for (const n of nodes) {
    const uniqueDeps = [...new Set(n.depends_on)];
    for (const dep of uniqueDeps) {
      if (!byId.has(dep)) {
        dangling.add(n.id);
        missingTargets.add(dep);
      } else {
        dependents.get(dep)!.push(n.id);
        inDegree.set(n.id, (inDegree.get(n.id) ?? 0) + 1);
      }
    }
  }

  if (dangling.size > 0) {
    const ids = [...dangling].sort();
    return {
      ok: false,
      reason: 'dangling_edge',
      offendingIds: ids,
      message: `Node(s) [${ids.join(', ')}] depend on id(s) not present in graph: ${[...missingTargets].sort().join(', ')}.`,
    };
  }

  const layers: string[][] = [];
  let frontier = nodes.filter((n) => (inDegree.get(n.id) ?? 0) === 0).map((n) => n.id).sort();
  let processed = 0;

  while (frontier.length > 0) {
    layers.push(frontier);
    processed += frontier.length;
    const next: string[] = [];
    for (const id of frontier) {
      for (const childId of dependents.get(id) ?? []) {
        const rem = (inDegree.get(childId) ?? 0) - 1;
        inDegree.set(childId, rem);
        if (rem === 0) next.push(childId);
      }
    }
    frontier = next.sort();
  }

  if (processed !== nodes.length) {
    const stuck = nodes
      .filter((n) => (inDegree.get(n.id) ?? 0) > 0)
      .map((n) => n.id)
      .sort();
    return {
      ok: false,
      reason: 'cycle',
      offendingIds: stuck,
      message: `Dependency cycle detected involving node(s): ${stuck.join(', ')}.`,
    };
  }

  return { ok: true, layers };
}

export interface StreamOrWebhookOutcome {
  readonly sub_issue_id: string;
  readonly task_status: 'COMPLETED' | 'FAILED' | 'CANCELLED' | 'TIMED_OUT';
  readonly build_passed?: boolean;
  readonly branch_name?: string;
  readonly head_sha?: string;
  readonly checks_passed?: boolean;
  readonly pr_merged?: boolean;
  readonly pr_closed_unmerged?: boolean;
}

export interface ReconcileChild {
  readonly sub_issue_id: string;
  readonly depends_on: readonly string[];
  readonly child_status: ChildStatus;
  readonly release_on?: ReleasePolicyType;
}

export interface StatusUpdate {
  readonly sub_issue_id: string;
  readonly child_status: ChildStatus;
  readonly blocked_reason?: string;
}

export interface ReconcilePlan {
  readonly statusUpdates: readonly StatusUpdate[];
  readonly toRelease: readonly string[];
  readonly predecessorVerdict: 'succeeded' | 'waiting' | 'failed';
  readonly orchestrationComplete: boolean;
}

const TERMINAL_CHILD_STATUSES: ReadonlySet<ChildStatus> = new Set(['succeeded', 'failed', 'skipped']);

/** Evaluate whether an upstream outcome satisfies a dependent node's release_on policy. */
export function evaluatePredecessorGate(
  outcome: StreamOrWebhookOutcome,
  policy: ReleasePolicyType = ReleasePolicy.PR_OPENED,
): 'satisfied' | 'pending' | 'failed' {
  if (outcome.task_status !== 'COMPLETED' || outcome.build_passed === false) {
    return 'failed';
  }
  if (policy === ReleasePolicy.PR_OPENED) {
    return outcome.branch_name ? 'satisfied' : 'failed';
  }
  if (policy === ReleasePolicy.CHECKS_GREEN) {
    if (!outcome.branch_name || outcome.pr_closed_unmerged) return 'failed';
    if (outcome.checks_passed === true) return 'satisfied';
    if (outcome.checks_passed === false) return 'failed';
    return 'pending';
  }
  // ReleasePolicy.MERGED
  if (outcome.pr_merged === true) return 'satisfied';
  if (outcome.pr_closed_unmerged === true) return 'failed';
  return 'pending';
}

/**
 * Compute atomic child status transitions & releases when an upstream task finishes
 * or receives a GitHub check_suite / pull_request webhook update.
 */
export function computeReconcilePlan(
  outcome: StreamOrWebhookOutcome,
  children: readonly ReconcileChild[],
  policy: ReleasePolicyType = ReleasePolicy.PR_OPENED,
): ReconcilePlan {
  const statusOf = new Map<string, ChildStatus>(children.map((c) => [c.sub_issue_id, c.child_status]));
  const updates: StatusUpdate[] = [];
  const toRelease: string[] = [];

  const verdict = evaluatePredecessorGate(outcome, policy);
  if (verdict === 'pending') {
    const orchestrationComplete = children.every((c) => TERMINAL_CHILD_STATUSES.has(statusOf.get(c.sub_issue_id)!));
    return {
      statusUpdates: [],
      toRelease: [],
      predecessorVerdict: 'waiting',
      orchestrationComplete,
    };
  }

  const setStatus = (id: string, status: ChildStatus, blockedReason?: string): void => {
    statusOf.set(id, status);
    updates.push({
      sub_issue_id: id,
      child_status: status,
      ...(blockedReason ? { blocked_reason: blockedReason } : {}),
    });
  };

  const predSucceeded = verdict === 'satisfied';
  setStatus(outcome.sub_issue_id, predSucceeded ? 'succeeded' : 'failed');

  if (predSucceeded) {
    for (const child of children) {
      if (statusOf.get(child.sub_issue_id) !== 'blocked') continue;
      if (child.depends_on.every((dep) => statusOf.get(dep) === 'succeeded')) {
        toRelease.push(child.sub_issue_id);
        setStatus(child.sub_issue_id, 'ready');
      }
    }
  } else {
    const dependents = new Map<string, string[]>();
    for (const child of children) {
      for (const dep of child.depends_on) {
        const list = dependents.get(dep) ?? [];
        list.push(child.sub_issue_id);
        dependents.set(dep, list);
      }
    }
    const queue = [outcome.sub_issue_id];
    const seen = new Set<string>();
    const reason = outcome.pr_closed_unmerged
      ? `PREDECESSOR_PR_CLOSED_UNMERGED:${outcome.sub_issue_id}`
      : `PREDECESSOR_FAILED:${outcome.sub_issue_id}`;

    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const depId of dependents.get(cur) ?? []) {
        if (seen.has(depId)) continue;
        seen.add(depId);
        const curStatus = statusOf.get(depId);
        if (curStatus === 'blocked' || curStatus === 'ready') {
          setStatus(depId, 'skipped', reason);
        }
        queue.push(depId);
      }
    }
  }

  const orchestrationComplete = children.every((c) => TERMINAL_CHILD_STATUSES.has(statusOf.get(c.sub_issue_id)!));
  return {
    statusUpdates: updates,
    toRelease,
    predecessorVerdict: predSucceeded ? 'succeeded' : 'failed',
    orchestrationComplete,
  };
}

export interface PredecessorBranch {
  readonly sub_issue_id: string;
  readonly branch_name: string;
  readonly head_sha?: string;
  /** True once the predecessor's PR is merged: its code is on the default branch, so do not stack on its (possibly deleted) branch. */
  readonly pr_merged?: boolean;
}

export interface StrictBaseBranchSelection {
  readonly base_branch: string;
  readonly merge_branches: readonly string[];
  readonly shape: 'root' | 'linear' | 'diamond';
  readonly strict_base_ref: boolean;
  readonly expected_base_sha?: string;
  readonly expected_merge_shas: Readonly<Record<string, string>>;
}

/**
 * Determine git base checkout & strict SHA assertions for a dependent child.
 * When policy === 'merged', predecessors are already on the default branch so we start from defaultBranch cleanly.
 */
export function selectBaseBranchStrict(params: {
  readonly predecessors: readonly PredecessorBranch[];
  readonly releaseOn?: ReleasePolicyType;
  readonly defaultBranch?: string;
}): StrictBaseBranchSelection {
  const defaultBranch = params.defaultBranch ?? 'main';
  if (params.predecessors.length === 0 || params.releaseOn === ReleasePolicy.MERGED) {
    return {
      base_branch: defaultBranch,
      merge_branches: [],
      shape: 'root',
      strict_base_ref: false,
      expected_merge_shas: {},
    };
  }

  const deduped = new Map<string, string | undefined>();
  for (const pred of params.predecessors) {
    // A merged predecessor is already on the default branch (squash/merge + branch delete is the
    // common case), so stacking on its branch would be wrong or impossible. Drop it from the stack set.
    if (pred.branch_name && pred.pr_merged !== true) {
      deduped.set(pred.branch_name, pred.head_sha);
    }
  }
  const branches = [...deduped.keys()].sort();
  if (branches.length === 0) {
    return {
      base_branch: defaultBranch,
      merge_branches: [],
      shape: 'root',
      strict_base_ref: false,
      expected_merge_shas: {},
    };
  }
  if (branches.length === 1) {
    const onlyBranch = branches[0];
    return {
      base_branch: onlyBranch,
      merge_branches: [],
      shape: 'linear',
      strict_base_ref: true,
      ...(deduped.get(onlyBranch) ? { expected_base_sha: deduped.get(onlyBranch) } : {}),
      expected_merge_shas: {},
    };
  }

  const mergeShas: Record<string, string> = {};
  for (const b of branches) {
    const sha = deduped.get(b);
    if (sha) mergeShas[b] = sha;
  }
  return {
    base_branch: defaultBranch,
    merge_branches: branches,
    shape: 'diamond',
    strict_base_ref: true,
    expected_merge_shas: mergeShas,
  };
}
