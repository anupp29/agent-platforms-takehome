# Update 3 Code & Verified Tests (`J1 + J2`)

Self-contained TypeScript and Python reference code & security/reliability tests accompanying the Update 3 report (`J1 + J2`).  
Zero third-party packages are required on **Node.js `>= 22.6`** (`--experimental-strip-types`, matching ABCA's `engines.node`) and **Python `>= 3.10`** stdlib. For **Node 20 LTS**, use the `npx --yes tsx --test` fallback below.

## Directory Layout

- `j1_dependency_review/` — Adversarial evaluation & test harness for the AI dependency solution (`J1`)
  - `dependency_contract.ts` — Side-by-side `runFlawedMinuteScanner()` vs. `onParentEventHardened()` + `InstrumentedTaskStore` (read-amplification counters, claim-first atomic release, `release_on` gates, cycle & fail-cascade checks)
  - `j1_three_tests.test.ts` — **The 3 tests requested in `J1`**: (1) zero full-table scans across 5,000+ historical tasks, (2) overlapping-tick concurrency race launching `TASK_B` exactly once, (3) `COMPLETED` vs. `checks_green` / `merged` / closed-unmerged cascade / branch stacking / cycles
- `j2_secure_billing_tool/` — Hardened read-only billing MCP tool rewrite & security test suite (`J2`)
  - `billing_tool_secure.py` — `SecureBillingMcpTool.get_invoice()` (static HTTPS config URL, strict `^inv_[A-Za-z0-9]{8,32}$` allowlist, vaulted read-only secret excluding `.env`, `sanitize_task_record_write()` token blocker, `RedactingAuditLogger`, server-derived `CallerContext` anti-BOLA check, `timeout_s`/`max_response_bytes`, redirects disabled)
  - `test_j2_security.py` — 7 security tests verifying SSRF/IMDS/traversal blocking, `.env`/admin key rejection, `TaskTable` token rejection, zero secret header leakage on 500s, cross-tenant IDOR denial, payload/redirect fail-closed guards, and config validation (userinfo/query/fragment, off-allowlist host, plain http)

## What these tests do and do not prove

- J1 tests run against an in-memory store (`InstrumentedTaskStore`) that models DynamoDB semantics. They demonstrate the failure modes of the proposed scanner (full scan, double start, COMPLETED != merged) and that the event-driven design avoids them. They do not exercise ABCA's own code. For tests against ABCA's real pure modules, see `update2_code/e1_dependencies/e1_vs_real_abca.test.ts` (needs `ABCA_REPO`).
- J2 tests run a Python rewrite against fake transports and a fake secret store. They check the control logic (origin pinning, tenant check, redaction, size/redirect limits), not a live billing API.

## Quick Run (10 / 10 Tests)

Run from inside `update3_code/`:

### Node 22.6+ / 24 & Python 3 (`bash`)
```bash
node --experimental-strip-types --test j1_dependency_review/j1_three_tests.test.ts

# Node 20 LTS fallback:
npx --yes tsx --test j1_dependency_review/j1_three_tests.test.ts

python3 -m unittest discover -s j2_secure_billing_tool -v
```

### Windows (`PowerShell`)
```powershell
node --experimental-strip-types --test j1_dependency_review\j1_three_tests.test.ts

# Node 20 LTS fallback:
npx --yes tsx --test j1_dependency_review\j1_three_tests.test.ts

python -m unittest discover -s j2_secure_billing_tool -v
```
