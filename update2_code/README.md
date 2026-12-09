# Update 2 Code & Verified Test Suite (`E1 + E5 + P2`)

Self-contained TypeScript, Python, and Cedar reference implementations and unit tests accompanying the Update 2 report (`E1 + E5 + P2`).  
Zero third-party packages are required on **Node.js `>= 22.6`** (`--experimental-strip-types`, matching ABCA's `engines.node`) and **Python `>= 3.10`** stdlib. For **Node 20 LTS** environments, use `npx tsx --test` (fallback shown below).

## Directory Layout

- `e1_dependencies/` — Generalized task DAG planner & admission/release engine (`ABCA E1`)
  - `dag_planner.ts` — Generalized Kahn `validateDag()`, `evaluatePredecessorGate()`, `computeReconcilePlan()`, `selectBaseBranchStrict()` (`pr_opened` | `checks_green` | `merged`)
  - `dependency_admission_and_release.ts` — Slot-free `TaskStatus.BLOCKED` admission, standalone predecessor `has_dependents` marking, merged-predecessor recording (`pr_merged`), and stranded/`429` budget recovery. The claim-first release (`blocked|ready -> releasing` before `createTaskCore`) **already exists** in ABCA (`cdk/src/handlers/shared/orchestration-release.ts`, ~L445-610); this file re-models it in memory so the new behaviour can be tested, it is not a new idea
  - `repo_strict_base_guard.py` — `BASE_BRANCH_DRIFT` guard for dependency children: fails closed on a missing or force-pushed predecessor branch, but keeps the intentional default-branch fallback when the predecessor PR is merged (`predecessor_merged`)
  - `e1_dependencies.test.ts` (`7` tests), `test_repo_strict_base.py` (`6` tests)
  - `e1_vs_real_abca.test.ts` (`5` differential tests that import the **real** ABCA `orchestration-dag.ts`, `orchestration-reconcile.ts`, `orchestration-base-branch.ts`; skipped unless `ABCA_REPO` is set; includes one test documenting an intentional behaviour difference)
- `e5_hitl_approval/` — Cross-server HITL pause/resume & cryptographic anti-TOCTOU gate (`Platform + ABCA E5`)
  - `approval_digest_and_gateway.py` — SQLite ACID `approvals` + `session_checkpoints` (Pod A pause -> Pod B resume), canonical digest + `base_state_hash`, role & self-approval enforcement (`403`), upstream `Idempotency-Key = approval_id`, and expiry sweeper
  - `approve_task_strict_and_reconciler_fix.ts` — Strict `expected_action_digest` & `this_call`-only scope guard, plus `reconcile-concurrency.ts` `AWAITING_APPROVAL` slot retention fix
  - `workflow_protection.cedar` — Soft-deny rules (`write_ci_workflow`, `bash_modify_ci_workflow`) protecting `.github/workflows/*` and `.gitlab-ci.yml`
  - `e5_hitl.test.ts` (`2` tests), `test_e5_approval.py` (`4` tests)
- `p2_observability_replay/` — End-to-end W3C tracing, scrubbed Run Ledger & safe replay (`Platform + ABCA P2`)
  - `otel_trace_and_replay.py` — `FixedObservabilityFacade`, W3C `traceparent` + caller attribution propagation, secret/PII scrubber, `RunTraceIndex`, and fail-closed `ReplayToolRouter` (`STUBBED_TOOLS` / `REPLAY_TOOL_MISS`)
  - `trace_propagation.ts` — Ingress `resolveOrMintTraceRoot` & safe sandbox subprocess env filtering (keeps `TRACEPARENT`, strips `OTEL_PYTHON_*`)
  - `p2_trace.test.ts` (`2` tests), `test_p2_trace_and_replay.py` (`4` tests)

## Quick Run (25 self-contained tests, +5 optional differential tests)

Counts: TypeScript `11` (E1 `7`, E5 `2`, P2 `2`) + Python `14` (E1 `6`, E5 `4`, P2 `4`) = `25`. The `5` differential tests need an ABCA checkout (see below).

Run from inside `update2_code/`:

### Node 22.6+ / 24 (Native Type Stripping, Zero Installs) & Python 3 (`bash`)
```bash
node --experimental-strip-types --test \
  e1_dependencies/e1_dependencies.test.ts \
  e5_hitl_approval/e5_hitl.test.ts \
  p2_observability_replay/p2_trace.test.ts

# Node 20 LTS fallback (if `--experimental-strip-types` is unsupported):
npx --yes tsx --test \
  e1_dependencies/e1_dependencies.test.ts \
  e5_hitl_approval/e5_hitl.test.ts \
  p2_observability_replay/p2_trace.test.ts

python3 -m unittest discover -s e1_dependencies -v
python3 -m unittest discover -s e5_hitl_approval -v
python3 -m unittest discover -s p2_observability_replay -v
```

### Windows (`PowerShell`)
```powershell
node --experimental-strip-types --test `
  e1_dependencies\e1_dependencies.test.ts `
  e5_hitl_approval\e5_hitl.test.ts `
  p2_observability_replay\p2_trace.test.ts

# Node 20 LTS fallback (if `--experimental-strip-types` is unsupported):
npx --yes tsx --test `
  e1_dependencies\e1_dependencies.test.ts `
  e5_hitl_approval\e5_hitl.test.ts `
  p2_observability_replay\p2_trace.test.ts

python -m unittest discover -s e1_dependencies -v
python -m unittest discover -s e5_hitl_approval -v
python -m unittest discover -s p2_observability_replay -v
```

## Differential tests against the real ABCA code (optional)

```bash
git clone https://github.com/aws-samples/sample-autonomous-cloud-coding-agents
ABCA_REPO=$PWD/sample-autonomous-cloud-coding-agents \
  node --experimental-strip-types --test e1_dependencies/e1_vs_real_abca.test.ts
```
Without `ABCA_REPO` the five tests are reported as skipped. These tests are the only ones that exercise ABCA's own code; every other test here runs against in-memory models written for this submission.
