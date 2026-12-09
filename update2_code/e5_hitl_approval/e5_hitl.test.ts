import test from 'node:test';
import assert from 'node:assert/strict';

import {
  approveTaskStrict,
  reconcileActiveCounts,
  type StrictApprovalRow,
  type TaskStateRow,
} from './approve_task_strict_and_reconciler_fix.ts';

test('approveTaskStrict rejects broad scopes and mismatched digest on critical gates', () => {
  const approvals = new Map<string, StrictApprovalRow>([
    [
      'task1#req1',
      {
        task_id: 'task1',
        request_id: 'req1',
        user_id: 'usr1',
        tool_name: 'Edit',
        tool_input_sha256: 'sha256:input',
        action_digest: 'sha256:ci_digest_123',
        base_blob_sha: 'blob001',
        strict_digest_binding: true,
        status: 'PENDING',
        deadline_epoch: 5000,
      },
    ],
  ]);
  const tasks = new Map<string, TaskStateRow>([
    [
      'task1',
      {
        task_id: 'task1',
        user_id: 'usr1',
        status: 'AWAITING_APPROVAL',
        awaiting_approval_request_id: 'req1',
      },
    ],
  ]);

  const broadScope = approveTaskStrict(approvals, tasks, {
    callerUserId: 'usr1',
    taskId: 'task1',
    requestId: 'req1',
    scope: 'all_session',
    expectedActionDigest: 'sha256:ci_digest_123',
    nowEpoch: 1000,
  });
  assert.equal(broadScope.httpStatus, 400);
  assert.equal(broadScope.code, 'BROAD_SCOPE_FORBIDDEN');

  const wrongDigest = approveTaskStrict(approvals, tasks, {
    callerUserId: 'usr1',
    taskId: 'task1',
    requestId: 'req1',
    scope: 'this_call',
    expectedActionDigest: 'sha256:wrong',
    nowEpoch: 1000,
  });
  assert.equal(wrongDigest.httpStatus, 409);
  assert.equal(wrongDigest.code, 'DIGEST_MISMATCH');

  const ok = approveTaskStrict(approvals, tasks, {
    callerUserId: 'usr1',
    taskId: 'task1',
    requestId: 'req1',
    scope: 'this_call',
    expectedActionDigest: 'sha256:ci_digest_123',
    nowEpoch: 1000,
  });
  assert.equal(ok.httpStatus, 202);
  assert.equal(approvals.get('task1#req1')?.status, 'APPROVED');
});

test('reconcileActiveCounts retains AWAITING_APPROVAL slots across 15m cron sweeps', () => {
  const counts = reconcileActiveCounts([
    { task_id: 't1', user_id: 'usr1', status: 'RUNNING' },
    { task_id: 't2', user_id: 'usr1', status: 'AWAITING_APPROVAL', awaiting_approval_request_id: 'r1' },
    { task_id: 't3', user_id: 'usr1', status: 'COMPLETED' },
    { task_id: 't4', user_id: 'usr1', status: 'BLOCKED' },
    { task_id: 't5', user_id: 'usr1', status: 'QUEUED' },
  ]);
  // RUNNING + AWAITING_APPROVAL = 2 active slots; COMPLETED/BLOCKED/QUEUED = 0 slots.
  assert.deepEqual(counts, { usr1: 2 });
});
