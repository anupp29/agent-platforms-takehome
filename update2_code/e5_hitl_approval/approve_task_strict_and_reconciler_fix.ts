/**
 * ABCA E5 Control-Plane Extensions:
 *   1. ``approveTaskStrict``: enforces expected_action_digest and forbids broad
 *      ApprovalScope values (all_session, write_path:*, etc.) on critical actions.
 *   2. ``countActiveTasksFixed``: fixes ``cdk/src/handlers/reconcile-concurrency.ts#L40-L48``
 *      omitting ``AWAITING_APPROVAL`` from active concurrency slot reconciliation.
 */

export type ApprovalStatus = 'PENDING' | 'APPROVED' | 'DENIED' | 'TIMED_OUT' | 'STRANDED' | 'CONSUMED';

export interface StrictApprovalRow {
  readonly task_id: string;
  readonly request_id: string;
  readonly user_id: string;
  readonly tool_name: string;
  readonly tool_input_sha256: string;
  readonly action_digest: string;
  readonly base_blob_sha?: string;
  readonly strict_digest_binding: boolean;
  readonly status: ApprovalStatus;
  readonly deadline_epoch: number;
  readonly scope?: string;
}

export interface TaskStateRow {
  readonly task_id: string;
  readonly user_id: string;
  readonly status: string;
  readonly awaiting_approval_request_id?: string;
}

export interface ApproveStrictInput {
  readonly callerUserId: string;
  readonly taskId: string;
  readonly requestId: string;
  readonly scope?: string;
  readonly expectedActionDigest?: string;
  readonly nowEpoch: number;
}

export interface ApproveStrictResult {
  readonly httpStatus: 202 | 400 | 403 | 404 | 409;
  readonly code?: string;
  readonly message?: string;
  readonly scope?: string;
}

/**
 * Validates and transitions PENDING -> APPROVED on ``TaskApprovalsTable``.
 * Mirrors ``approve-task.ts`` cross-table conditional invariant while adding
 * strict single-call + cryptographic action_digest binding checks.
 */
export function approveTaskStrict(
  approvals: Map<string, StrictApprovalRow>,
  tasks: Map<string, TaskStateRow>,
  input: ApproveStrictInput,
): ApproveStrictResult {
  const key = `${input.taskId}#${input.requestId}`;
  const row = approvals.get(key);
  const task = tasks.get(input.taskId);

  if (!row || !task) {
    return { httpStatus: 404, code: 'APPROVAL_NOT_FOUND', message: 'Pending approval not found.' };
  }
  if (row.user_id !== input.callerUserId || task.user_id !== input.callerUserId) {
    return { httpStatus: 404, code: 'APPROVAL_NOT_FOUND', message: 'Pending approval not found.' };
  }
  if (row.status !== 'PENDING') {
    return { httpStatus: 409, code: 'ALREADY_DECIDED', message: `Approval already in status ${row.status}.` };
  }
  if (input.nowEpoch >= row.deadline_epoch) {
    return { httpStatus: 409, code: 'APPROVAL_EXPIRED', message: 'Approval deadline has elapsed.' };
  }
  if (task.status !== 'AWAITING_APPROVAL' || task.awaiting_approval_request_id !== input.requestId) {
    return { httpStatus: 409, code: 'TASK_NOT_AWAITING', message: 'Task is not waiting on this request_id.' };
  }

  const effectiveScope = input.scope ?? 'this_call';
  if (row.strict_digest_binding) {
    if (effectiveScope !== 'this_call') {
      return {
        httpStatus: 400,
        code: 'BROAD_SCOPE_FORBIDDEN',
        message: 'Critical workflow/payment gates require single-use scope "this_call".',
      };
    }
    if (!input.expectedActionDigest || input.expectedActionDigest !== row.action_digest) {
      return {
        httpStatus: 409,
        code: 'DIGEST_MISMATCH',
        message: 'Caller expected_action_digest does not match reviewed pending action.',
      };
    }
  }

  approvals.set(key, {
    ...row,
    status: 'APPROVED',
    scope: effectiveScope,
  });

  return { httpStatus: 202, scope: effectiveScope };
}

/**
 * Fix for ``cdk/src/handlers/reconcile-concurrency.ts#L40-L48``.
 * Buggy production code omitted ``AWAITING_APPROVAL``, leaking a user's
 * concurrency slot on every 15-minute cron tick while paused on HITL.
 */
export const RECONCILED_ACTIVE_STATUSES: ReadonlySet<string> = new Set([
  'SUBMITTED',
  'HYDRATING',
  'RUNNING',
  'AWAITING_APPROVAL',
  'FINALIZING',
]);

export function reconcileActiveCounts(tasks: readonly TaskStateRow[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const t of tasks) {
    if (!RECONCILED_ACTIVE_STATUSES.has(t.status)) continue;
    counts[t.user_id] = (counts[t.user_id] ?? 0) + 1;
  }
  return counts;
}
