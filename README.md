# Physarum Software — Agent Platforms & Background Coding Agents

Code-verified architectural analysis, working platform extensions (`E1 + E5 + P2`), AI-code security/scale audits (`J1 + J2`), and runnable test suites across `aws-samples/sample-autonomous-cloud-coding-agents` (**ABCA**) and `aws-samples/sample-agentic-platform@d94cc2fe` (**Agentic Platform**).

> **New Here? Start With the Plain-English Story:** Read [**`SUMMARY.md` — Complete Project Narrative & Executive Walkthrough**](./SUMMARY.md) for a jargon-free, end-to-end explanation of what both platforms do, every hidden code reality we uncovered, what we built and tested, and why every architectural choice holds up under review.  
> **Live Web Portal:** [**`anupp29.github.io/agent-platforms-takehome/`**](https://anupp29.github.io/agent-platforms-takehome/)

---

## Executive Overview (What We Recognized, Built & Proved)

Modern agent infrastructure splits into two distinct workloads that share governance needs without sharing execution risk:
- **Background Coding Robots (`ABCA`):** Accept unattended software tasks, pass zero-compute admission and monthly USD checks before launching compute, wait in a FIFO queue when user slots are full, edit/test code inside sealed `8h` workspaces under Cedar policies, and open Pull Requests with 4-layer crash recovery.
- **Interactive Chat Assistants (`Agentic Platform`):** Serve live streaming answers (`30–60s` SLO) while holding **zero direct AWS database or Bedrock IAM roles** via IRSA—routing model calls, memory, and tools strictly through governed gateways.

### Key Findings Uncovered Directly in Source Code (vs. Docs & Diagrams)
1. **Chat Figure 2 Divergence & Singleton Leak (`U2`):** `agentic_chat_agent.py` makes zero calls to `MemoryGatewayClient` or `RetrievalGatewayClient` (so yesterday's context is neither read nor saved), shares a module-level `StrandsAgenticChatAgent` singleton across requests (`self.agent.messages` leaks between callers), `CognitoTokenAuthConverter` crashes (`AttributeError`) on Cognito ID tokens lacking `client_id`, and `ObservabilityFacade` calls `setup_*` while `OpenTelemetryProvider` defines `_setup_*`.
2. **ABCA Concurrency Slot Leak & Doc Mismatches (`U1`):** `reconcile-concurrency.ts#L40-L48` omits `AWAITING_APPROVAL` from active tasks (releasing paused concurrency slots within `0–15` minutes), `ORCHESTRATOR.md`'s hourly cap is absent in `cdk/src`, `ensure_pr` adopts an existing agent-opened PR before creating one (`post_hooks.py#L711-L729`), `aws_session.py` only fails closed when `AGENT_SESSION_ROLE_ARN` is configured, and `DnsFirewall` deploys in alert-only (`observationMode: true`) mode.
3. **Hidden Dependency & Telemetry Traps Fixed in Our Code (`E1, E5, P2`):** `orchestration-reconciler.ts#L276-L279` drops standalone predecessors missing `orchestration_id`; `soft_deny.cedar` lacks CI rules across `write_file` and `execute_bash`; and running `e1_vs_real_abca.test.ts` directly against ABCA's actual `.ts` modules caught and aligned a real `dangling_edge` (`n.id` vs. `dep`) ID mismatch plus safe fallback behavior when a predecessor PR is squash-merged and its branch deleted.

---

## Live Reports, Code Bundles & Chat Logs

| Deliverable | Coverage & Key Decision | Live Link / Source |
|---|---|---|
| **Complete Story (`SUMMARY.md`)** | Plain-English narrative, tradeoffs, defensibility & all 8 figures | [**Read `SUMMARY.md`**](./SUMMARY.md) |
| **Unpicked Options (`unexplored.md`)** | Deep-dive audits & designs for `E2–E4`, `E6`, `P1`, `D1–D2`, and `J3` | [**Read `unexplored.md`**](./unexplored.md) |
| **Interactive Web Portal** | Unified browser entry point with CI & verification ledger | [`anupp29.github.io/agent-platforms-takehome/`](https://anupp29.github.io/agent-platforms-takehome/) |
| **Update 1 (`U1–U3`)** | End-to-end ABCA & Agentic Platform trace + Shared Control Plane design | [`update-1.html`](https://anupp29.github.io/agent-platforms-takehome/update-1.html) · [Chat Log](./chat_logs/Chat_Log_Update_1_Understanding_the_Platforms.md) |
| **Update 2 (`E1 + E5 + P2`)** | DAG dependencies, digest-bound HITL safety, W3C OTEL tracing & stubbed replay | [`update-2.html`](https://anupp29.github.io/agent-platforms-takehome/update-2.html) · [`update2_code/`](./update2_code/README.md) · [Chat Log](./chat_logs/Chat_Log_Update_2_Extending_the_Platforms.md) |
| **Update 3 (`J1 + J2 + Reflection`)** | Poller critique + 3 tests, zero-trust billing tool rewrite (`6` flaws closed), 5-line reflection | [`update-3.html`](https://anupp29.github.io/agent-platforms-takehome/update-3.html) · [`update3_code/`](./update3_code/README.md) · [Chat Log](./chat_logs/Chat_Log_Update_3_Judging_AI_Solutions.md) |
| **Full Session & Audit Notes** | Complete clarified transcript + honest attribution & post-review fix log | [`Sanitized_Raw_AI_Chat_Transcript.md`](./chat_logs/Sanitized_Raw_AI_Chat_Transcript.md) · [`Engineering_Reasoning_And_Insights_Notes.md`](./chat_logs/Engineering_Reasoning_And_Insights_Notes.md) |

---

## Visual Architecture & Execution Walkthrough (All 8 Figures)

### Part 1 — Understanding Both Platforms & Combining Them Safely (`U1, U2, U3`)

![Figure 1 (U1) — ABCA Lifecycle, Pre-Compute Admission & Crash Recovery](./assets/diagrams/u1_fig1.png)
*Figure 1 (U1): Zero-compute pre-flight admission (`createTaskCore`), `9h` Lambda Durable orchestrator, `8h` isolated workspace, 4-layer crash recovery, and verified ABCA code gaps.*

![Figure 2 (U2) — Agentic Platform Request Trace: Figure 2 Ideal vs. Actual Code](./assets/diagrams/u1_fig2.png)
*Figure 2 (U2): FastAPI/Strands chat request flow, IRSA gateway isolation, zero-gateway-call divergence in `agentic_chat_agent.py`, singleton leak, ID-token auth bug, and direct `boto3`/model bypasses.*

![Figure 3 (U3) — Unified Enterprise Gateway Control Plane & Separate Execution Planes](./assets/diagrams/u1_fig3.png)
*Figure 3 (U3): Shared QOS-tiered LLM, strict `user:`/`repo:` Memory, vaulted SaaS MCP, and live USD metering gateways isolated behind cryptographic `workload_type` identity.*

### Part 2 — Extending the Platforms (`E1 + E5 + P2`)

![Figure 1 (E1) — Generalized Task Dependency DAG, Admission & Idempotent Release](./assets/diagrams/u2_fig1.png)
*Figure 1 (E1): Generalized `OrchestrationTable` DAGs, slot-free `TaskStatus.BLOCKED` pre-allocation, standalone predecessor fix, webhook gates (`pr_opened`/`checks_green`/`merged`), ABCA's existing claim-first release kept, and merged-aware checkout guard.*

![Figure 2 (E5) — Cross-Pod Stateless Pause/Resume & Cryptographic Anti-TOCTOU Gate](./assets/diagrams/u2_fig2.png)
*Figure 2 (E5): Stateless Pod A → Pod B resume via Postgres checkpoints, SHA-256 `action_digest` + live `base_state_hash` single-use verification at the executing boundary, CI Cedar protection, and `reconcile-concurrency.ts` slot fix.*

![Figure 3 (P2) — End-to-End W3C Traceability, S3 Run Ledger & Safe Stubbed Replay](./assets/diagrams/u2_fig3.png)
*Figure 3 (P2): Fixing `ObservabilityFacade` / `TelemetryMiddleware` bugs, preserving `TRACEPARENT` safely across repo subprocesses, KMS-scrubbed S3 run ledgers (`O(1)` index), and fail-closed `REPLAY_MODE=STUBBED_TOOLS`.*

### Part 3 — Judging AI Solutions (`J1 + J2`)

![Figure 1 (J1) — Flawed 1-Minute Poller vs. Event-Driven ABCA DAG Engine](./assets/diagrams/u3_fig1.png)
*Figure 1 (J1): Why naive 60-second `ScanCommand` polling fails on `O(N)` scale, overlapping double-starts, and raw `COMPLETED` != merged semantics—paired with the 3 executable tests in `j1_three_tests.test.ts`.*

![Figure 2 (J2) — Exploit Chain vs. Hardened Zero-Trust MCP Billing Boundary](./assets/diagrams/u3_fig2.png)
*Figure 2 (J2): Closing SSRF, `.env` admin key exposure, `TaskTable` token persistence, raw failure header logs, cross-tenant BOLA, and unscrubbed JSON behind `ValidatedBillingConfig` and server `ContextVar` identity. (Banner in PNG notes initial `6/6` pass prior to adding `test_7` for negative config bounds; live suite runs `7/7 PASS`.)*

---

## Defensibility, Verification Matrix & Honest Boundaries

Every architectural decision in this repository is backed by **reproducible local tests and direct code inspection**, with boundaries stated explicitly so nothing is overstated:

- **Update 2 Core (`25/25 PASS` in CI & locally):** `11/11` TypeScript (`7` E1 + `2` E5 + `2` P2) + `14/14` Python (`6` E1 + `4` E5 + `4` P2) running on zero external packages via Node 22 `--experimental-strip-types` (Node 20 LTS `npx tsx` supported) and Python 3 stdlib against in-memory/SQLite harnesses.
- **Update 2 Differential Parity vs. Real ABCA Code (`5/5 PASS` with `ABCA_REPO` set):** [`e1_vs_real_abca.test.ts`](./update2_code/e1_dependencies/e1_vs_real_abca.test.ts) directly imports ABCA's actual `orchestration-dag.ts`, `orchestration-reconcile.ts`, and `orchestration-base-branch.ts` modules (cleanly skipping in CI when external checkout is omitted), verifying identical layer ordering, rejection reasons, `offendingIds`, release/skip sets, and one explicitly documented `pr_opened` `branch_name` requirement.
- **Update 3 (`10/10 PASS` in CI & locally):** `3/3` TypeScript (`J1` scale, overlap race, `COMPLETED` semantics + cycle cascade) + `7/7` Python (`J2` SSRF/IMDS/traversal, `.env` ban, token write blocking, `_SAFE_LOG_HEADER_ALLOWLIST` header redaction, BOLA check, payload/redirect bounds, and `test_7` `ValidatedBillingConfig` validation).
- **Known Intentional Boundaries:**
  - Standalone reference tests simulate AWS DynamoDB, Postgres, and upstream billing APIs in memory/SQLite without cloud deployment; `e1_vs_real_abca.test.ts` is the direct real-code harness.
  - DNS rebinding of allowlisted hostnames (`J2`) belongs at VPC DNS Firewall / egress-proxy IP controls rather than URL regex validation.
  - Indirect helper scripts targeting `.github/workflows/*` (`E5`) require a git pre-commit/post-hook diff check alongside Cedar command/write rules.

---

## Quick Run Locally (Zero Third-Party Installs)

Both code packs use only built-in **Node.js `>= 22.6`** (`--experimental-strip-types`; Node 20 LTS fallback via `npx --yes tsx --test`) and **Python `>= 3.10`** standard library.

### 1. Update 2 Suite (`25` unit tests + `5` optional real-ABCA differential tests)

```bash
cd update2_code

# TypeScript core suite (11/11 PASS: E1=7, E5=2, P2=2)
node --experimental-strip-types --test \
  e1_dependencies/e1_dependencies.test.ts \
  e5_hitl_approval/e5_hitl.test.ts \
  p2_observability_replay/p2_trace.test.ts

# Node 20 LTS fallback:
# npx --yes tsx --test e1_dependencies/e1_dependencies.test.ts e5_hitl_approval/e5_hitl.test.ts p2_observability_replay/p2_trace.test.ts

# Python suite (14/14 PASS: E1=6, E5=4, P2=4)
python3 -m unittest discover -s e1_dependencies -v
python3 -m unittest discover -s e5_hitl_approval -v
python3 -m unittest discover -s p2_observability_replay -v
```

#### Optional: Differential Parity vs Real ABCA Modules (`5/5` PASS)
```bash
git clone https://github.com/aws-samples/sample-autonomous-cloud-coding-agents
ABCA_REPO="$PWD/sample-autonomous-cloud-coding-agents" \
  node --experimental-strip-types --test update2_code/e1_dependencies/e1_vs_real_abca.test.ts
```

### 2. Update 3 Suite (`10/10` tests)

```bash
cd update3_code

# TypeScript (3/3 PASS: J1 scale, overlap double-start race, COMPLETED vs verified/merged semantics)
node --experimental-strip-types --test j1_dependency_review/j1_three_tests.test.ts

# Python (7/7 PASS: SSRF/IMDS/traversal, .env admin secret ban, token persistence, header redaction, BOLA, bounds/redirects, config checks)
python3 -m unittest discover -s j2_secure_billing_tool -v
```

---

## Repository Structure

```text
.
├── .github/workflows/ci.yml   # Automated Node 22 + Python 3.12 test run on every push
├── .gitattributes              # Consistent LF line endings across Linux CI & Windows
├── .nojekyll                   # Serves static HTML reports directly on GitHub Pages
├── SUMMARY.md                  # Complete non-technical & architectural narrative + all 8 figures
├── unexplored.md               # Deep-dive audits & designs for unpicked options (E2-E4, E6, P1, D1-D2, J3)
├── README.md                   # Executive overview, visual walkthrough, quick run & defensibility guide
├── assets/diagrams/            # Lossless-optimized PNG figures (u1..u3)
├── chat_logs/                  # Sanitized AI chat transcripts (U1–U3 splits + combined) & notes
├── index.html                  # GitHub Pages landing portal
├── update-1.html               # Update 1 (U1–U3) interactive report
├── update-2.html               # Update 2 (E1 + E5 + P2) interactive report
├── update-3.html               # Update 3 (J1 + J2 + Reflection) interactive report
├── update2_code/               # E1, E5, P2 TypeScript, Python & Cedar implementations + tests
└── update3_code/               # J1 TypeScript contract tests + J2 hardened Python billing tool
```

### Enabling GitHub Pages (First Time)
In GitHub repository **Settings &rarr; Pages &rarr; Build and deployment**:
1. Set **Source** to **Deploy from a branch**
2. Select Branch **`main`** and folder **`/ (root)`**, then click **Save**.
3. The portal and all three HTML reports render live at `https://anupp29.github.io/agent-platforms-takehome/`.
