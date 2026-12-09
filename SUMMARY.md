# Complete Project Summary — Agent Platforms & Background Coding Agents

> **Read the short story first:** This document explains everything accomplished across all three updates of the Physarum Software take-home assignment in **clear, everyday language first**—what the problem is, what hidden realities we uncovered inside the actual codebases, what we designed and tested, *why* each engineering tradeoff holds up under pushback, and where the honest boundaries lie.  
> For quick navigation: [**Overview Portal**](https://anupp29.github.io/agent-platforms-takehome/) · [**Repository README**](./README.md) · [**Verified Code Suites**](./update2_code/README.md) & [**Update 3 Code**](./update3_code/README.md) · [**AI Chat Logs**](./chat_logs/Engineering_Reasoning_And_Insights_Notes.md)

---

## The Big Picture (Explained for Anyone)

Imagine a software company running two very different kinds of AI assistants side by side:

1. **Unattended Coding Robots (`ABCA` — Background Coding Agents):** You give one a ticket (*"fix a typo"* or *"add an API endpoint"*). Nobody watches it type in an editor. Behind the scenes, it has to pass safety and budget checks, wait its turn if too many jobs are already running, spin up an isolated clean-room workspace, edit and test the code safely, and deliver a Pull Request for a human engineer to review.
2. **Live Interactive Chat Assistants (`Agentic Platform`):** An employee or customer asks a question in chat (*"Summarise what we discussed yesterday"* or *"Check this invoice"*). They expect tokens streaming back in seconds. To keep the system safe, the chat service is supposed to hold **zero direct keys** to company databases or AI models—every call must travel through shared **Gateways** (like airport security checkpoints that check identity, count spending, and log what happened).

Our job across three stages was:
- **Part 1 (Understand):** Trace both systems from top to bottom in the *real code* (not just diagrams or docs), spot where reality differs from design diagrams, and design a unified architecture so one company doesn't maintain two separate billing, memory, and model stacks.
- **Part 2 (Extend):** Design and prove three real extensions in runnable code—chaining dependent coding jobs in order (`E1`), pausing risky agent actions for a human approval (`E5`), and recording end-to-end "black-box" traces so engineers can safely replay a bad answer without repeating real-world side effects (`P2`).
- **Part 3 (Judge AI Code):** Audit flawed solutions produced by AI tools, prove their failure modes with adversarial tests (`J1`), rewrite an insecure billing tool to zero-trust standards (`J2`), and capture what we got wrong and corrected along the way.

---

## Part 1 — Understanding What Actually Exists Today (`Update 1: U1, U2, U3`)

### U1: Inside One Background Coding Job (Zero-Compute Gatekeeper to Pull Request)

Think of ABCA like an automated factory with a **zero-cost front desk** before any expensive machinery powers on:

1. **Front-Desk Bouncer (Pre-Compute Admission):** When a developer submits a coding task from the CLI, web firewall + API Gateway authenticate their identity and hand the request to an admission gate (`createTaskCore`). Before allocating a single second of sandbox compute, it verifies: *Is the workflow/model permitted? Is this repository onboarded? Did the user already submit this exact idempotent request? Does their personal or team monthly budget still have headroom (strongly consistent check)? Does the prompt pass AI input guardrails?* Any failure stops immediately with `400`, `409`, `422`, or `429`—spending zero container money.
2. **Patient Coordinator (`9h` Durable Orchestrator):** Rather than Step Functions or SQS queues, ABCA uses AWS Lambda Durable Execution plus a DynamoDB priority index (`StatusIndex`) checked every minute. If a developer already hits their concurrency ceiling (`10` active tasks by default in CDK deployment, `3` fallback in handler code), new tasks wait quietly in a `QUEUED` line without holding compute resources. Before hydrating context, it pings GitHub to confirm permissions (`WRITE`/`MAINTAIN`/`ADMIN`) so dead tokens fail early.
3. **Sealed `8h` Clean-Room Workshop:** The worker boots inside an isolated runtime (`AgentCore`, `ECS`, or `Lambda MicroVM`), locks permissions via STS session tags (`{user_id, repo, task_id}`), verifies attachment checksums, clones the codebase on a dedicated task branch, captures a pre-edit baseline test run, and runs the coding agent under **Cedar security policy rules**, `StuckGuard` loop detection, and secret output scanning.
4. **Safety-Net Delivery & Four-Layer Crash Recovery:** All state lives in DynamoDB (`TaskTable` plus side tables for events, concurrency, budgets, approvals, nudges, and dependency graphs). If the agent crashes, four independent defenses clean up cleanly: caught-exception trace uploads, an unhealthy `/ping` (`503`) watcher on the daemon thread, staggered stale (`240s`) vs. missing (`360s`) heartbeats + ECS exit-code polling (`1`/`5`/`3` thresholds), and scheduled orphan sweepers (`1,200s` hydrating / `7,200s` unapproved, plus a `15m` concurrency counter reconciler).

![Figure 1 (U1) — ABCA Lifecycle, Admission Gates & Crash Recovery](./assets/diagrams/u1_fig1.png)
*Figure 1 (U1): How a single coding request moves through pre-compute gates, durable queueing, sealed execution, four recovery layers, and exact implementation gaps verified in code.*

### What We Recognized vs. Docs in U1 (Why Direct Code Reading Matters)
- **Existing `reconcile-concurrency` slot-leak bug:** The 15-minute concurrency counter reconciler omitted `AWAITING_APPROVAL` from its active-task filter—meaning paused tasks waiting on a human lost their concurrency slots within `0–15` minutes, letting users exceed intended parallel limits.
- **Unimplemented hourly rate limit:** Design docs (`ORCHESTRATOR.md`) describe an hourly submit cap that does not exist in `cdk/src`.
- **Two assumptions we corrected ourselves in code:** `ensure_pr` in `post_hooks.py` actually checks for and adopts a PR the agent already opened before creating one as a safety net; `aws_session.py` only fails closed when `AGENT_SESSION_ROLE_ARN` is configured; and `DnsFirewall` runs in alert-only (`observationMode: true`) rather than blocking egress.

---

### U2: Inside One Live Chat Turn (Intended Architecture vs. Live Reality)

In theory (`Figure 2` of the assignment prompt), a user asking *"Summarise what we discussed yesterday"* enters an agent server that verifies who they are, reads yesterday's conversation from a Memory Gateway, optionally checks a Retrieval Gateway, asks a Model Gateway for a streaming reply, and saves the new turn back to memory—all without the agent ever holding AWS database or Bedrock keys.

Reading the actual Python and Terraform files uncovered four major differences between the diagram and reality:
1. **Clean three-layer shell, but zero history wired:** The FastAPI HTTP edge (`server.py`), business bridge (`agentic_chat_controller.py`), and Strands agent (`agentic_chat_agent.py`) are cleanly separated—**yet `agentic_chat_agent.py` makes zero calls to the Memory or Retrieval Gateways.** Yesterday's context is never read or saved.
2. **Cross-caller memory leak on a shared singleton:** Because `agentic_chat_controller.py` instantiates a single module-level `StrandsAgenticChatAgent()` shared across requests in the same pod, one user's messages linger in memory (`self.agent.messages`) and leak into the next user's model call—like sharing one physical notepad between customers!
3. **Identity & observability bugs under the hood:** The Cognito auth converter branches on `client_id` (present on Access tokens, missing on ID tokens), crashing (`AttributeError`) on valid Cognito ID tokens. Meanwhile, `ObservabilityFacade` calls `setup_tracing()` while `OpenTelemetryProvider` only implements `_setup_tracing()`, `TelemetryMiddleware` is unwired, and `litellm_gateway_client.py` drops caller tokens in favor of a single static `LITELLM_MASTER_KEY` with `disable_spend_logs: true` in Helm.
4. **Gateways work as an IRSA firewall—with noted bypasses:** Terraform restricts agent pods solely to reading their own secret (`secretsmanager:GetSecretValue`), keeping Bedrock and Aurora RDS permissions confined to gateway roles. However, several sibling modules in the repo (`kb_tool.py`, `bedrock_kb_mcp_server`, `athena_tools.py`, `glue_tools.py`, `jira_agent.py`, `strands_glue_athena/agent_service.py`) still bypass the gateways via direct `boto3` calls or direct Strands Bedrock models.

![Figure 2 (U2) — Agentic Platform Request Trace: Figure 2 Ideal vs. Actual Code](./assets/diagrams/u1_fig2.png)
*Figure 2 (U2): Side-by-side comparison of the intended gateway chat flow against the real FastAPI middleware, singleton leak, Cognito ID-token crash, IRSA wall, and direct bypass exceptions.*

---

### U3: Putting Both Together (One Shared Control Plane, Two Execution Planes)

If one company builds both platforms together, the core architectural principle is **share the tollbooths, utilities, and safety ledgers; never mix the workspaces**:

- **What Should Be Shared (Control Plane):** One **LLM Gateway** (QOS priority lanes so coding batch traffic never starves interactive chat; distinct per-workload virtual keys replacing `LITELLM_MASTER_KEY`), one **Memory Gateway** (strictly partitioned namespaces), one **Retrieval & SaaS MCP Gateway** (keeping Jira/Linear/OAuth secrets out of sandboxes), and unified **USD Budget Reservations + W3C OpenTelemetry Tracing**.
- **What Must Stay Strictly Separate (Execution Planes):** Interactive chat pods stay fast, stateless (`30–60s` SLO), and driven by vetted user tools; ABCA stays an asynchronous (`9h` orchestrator / `8h` sealed sandbox) local workspace loop running `git`, `mise`, builds, and Cedar policies against untrusted repositories.
- **What Coding Agents Gain vs. What Gets Hard:** Coding agents gain real-time USD spending cutoffs (fixing today's post-terminal budget race), zero Bedrock IAM keys in untrusted sandboxes, and centralized SaaS token governance. The hard parts: Claude Code protocol coupling (`CLAUDE_CODE_USE_BEDROCK=1` relies on Bedrock cache headers and usage stats for SDK cost limits), `8h` runs outliving short user JWTs (needing an out-of-env credential broker), keeping fast `Read`/`Edit`/`git`/`1,800s` test loops local, and keeping `repo:{org/repo}` memory separate from private `user:{id}` memory (especially since ABCA repo-less `#248` tasks already write `user:{user_id}`).
- **The Two Biggest Risks of Sharing:**
  1. *Noisy-Neighbor Outages & Shared-Key SPOF:* Heavy 100K-token coding bursts drain shared Bedrock rate limits or crash a single shared gateway for live chat users. Fixed with strict P0/P1 QOS pools, separate virtual keys, and orchestrator backpressure (`QUEUED`).
  2. *Trust-Boundary Collapse:* Poisoned `README` / `.claude/` / issue text inside a cloned repository could use shared gateways to read private human chat history or trigger human SaaS tools. Fixed with cryptographic `workload_type` (`chat` vs. `coding_sandbox`) attestation on every gateway call, strict `user:` vs. `repo:` ACLs, out-of-env token brokers, and switching `DnsFirewall` from alert (`observationMode: true`) to `BLOCK`.

![Figure 3 (U3) — Unified Enterprise Gateway Control Plane & Separate Execution Planes](./assets/diagrams/u1_fig3.png)
*Figure 3 (U3): Shared enterprise control plane (QOS LLM lanes, partitioned memory ACLs, vaulted SaaS tools, live metering) serving two physically separated execution planes.*

---

## Part 2 — Extending Both Platforms (`Update 2: E1 + E5 + P2`)

Instead of scattering superficial sketches across all ten optional questions, we committed strictly to **E1 (Required) + E5 (Human Approvals) + P2 (End-to-End Trace & Safe Replay)** and backed every claim with runnable code, negative tests, and differential verification against ABCA's actual modules.

### Why These Three Together Are Highly Defensible
- **E1 + E5 + P2 form one coherent production reliability story:** ordered execution (`E1`), safe side-effect pauses (`E5`), and deterministic incident debugging (`P2`)—and E5 directly closes the live `reconcile-concurrency.ts` slot leak we found in Update 1 while P2 directly closes the live `ObservabilityFacade` crash found in Update 1.

---

### E1: Running Dependent Tasks in Order (`Task B` Starts From `Task A`'s Branch)

**Plain-English Story:** Imagine Task A says *"add a new column to the orders database"* and Task B says *"build an API endpoint that uses that new column."* Starting Task B on `main` fails immediately because the column doesn't exist yet—and starting Task B twice doubles cloud bills and opens conflicting Pull Requests.

**Key Tradeoffs & Why Our Design Wins Under Pushback:**
1. **Separate dependency table (`OrchestrationTable`) vs. list inside `TaskTable` or external Jira/Linear tickets:** Storing dependency arrays inside `TaskTable` forces expensive full-table scans because DynamoDB secondary indexes cannot index array elements; relying on Jira/Linear fails CLI/API tasks. Generalizing ABCA's existing `OrchestrationTable` (`graph_source: cli|api|linear|jira`) gives instant `O(dependents)` reverse lookups via existing GSIs while supporting all intake channels seamlessly.
2. **Pre-allocated `TaskStatus.BLOCKED` vs. returning `null` or starting `SUBMITTED`:** Returning no ID breaks `bgagent watch`/`cancel` and stops users chaining `C --depends-on B`. Putting `B` into `SUBMITTED` consumes concurrency slots while sitting idle. Pre-allocating `B`'s ULID in slot-free `TaskStatus.BLOCKED` (mirroring `PENDING_UPLOADS`) gives users an immediate handle while holding **0 concurrency slots and USD 0 budget**.
3. **What "finished" means (`pr_opened` vs. `checks_green` vs. `merged`):** Hardcoding `merged` stalls developer automation behind days of human review; hardcoding `pr_opened` risks building an API endpoint on broken database migrations. Supporting an explicit `release_on` policy (`pr_opened` default requiring a non-empty `branch_name`; `checks_green` recommended for migrations via `check_suite.completed`; `merged` via `pull_request.closed`) lets callers pick velocity vs. safety explicitly, stacking cleanly on `origin/<A.branch>` pinned to `expected_base_sha`, supporting multi-branch diamonds (`N >= 2`), and resetting cleanly to `main` once merged.

**Hidden Realities Fixed & Self-Corrected:**
- ABCA's `parseTerminalTaskRecord()` previously ignored stream events missing `orchestration_id`; we stamp `orchestration_id` + `has_dependents: true` on standalone predecessors at intake so downstream children actually wake up.
- ABCA's `orchestration-release.ts` **already** uses a claim-first conditional transition (`blocked|ready -> releasing`) before `createTaskCore()`—we explicitly credit and preserve this existing lock rather than claiming it as new.
- **Squash-merge fix discovered during code review:** Our initial strict base-branch guard failed on *any* missing predecessor branch—which would deadlock whenever Task A was squash-merged and its branch deleted while Task B waited in the queue. We refined `repo_strict_base_guard.py` to check live merged PR state (`predecessor_merged`) and fall back to default `HEAD` **only** when merged, still failing closed with `BASE_BRANCH_DRIFT` on unmerged deletion or force-push drift.
- **Differential verification parity:** Running `e1_vs_real_abca.test.ts` directly against ABCA's real `orchestration-dag.ts`, `orchestration-reconcile.ts`, and `orchestration-base-branch.ts` caught a bug in our own `dag_planner.ts` (`dangling_edge` needed to return the carrying node `n.id`, not the missing target `dep`), aligning us 1:1 with ABCA.

![Figure 1 (E1) — Generalized Task Dependency DAG, Admission & Idempotent Release](./assets/diagrams/u2_fig1.png)
*Figure 1 (E1): Pre-allocated slot-free BLOCKED admission, standalone predecessor stream fix, GitHub webhook gates, ABCA's existing claim-first release, and merged-aware base-branch checkout.*

---

### E5: Asking a Human Before Risky Actions (Refunds & CI Workflow Changes)

**Plain-English Story:** If a customer support agent prepares a USD 10 refund—or a coding agent tries to rewrite `.github/workflows/deploy.yml`—it must pause cleanly, let servers restart or autoscale while the manager takes an hour to respond, verify the exact change wasn't secretly altered between review and execution, and clean up safely if nobody ever approves.

**Key Tradeoffs & Safety Guarantees:**
1. **Durable Checkpoint Resume Across Servers (`Pod A -> Pod B`):** Holding an HTTP connection open or pinning work to one pod fails whenever a load balancer times out or Kubernetes rolls pods. Removing the chat controller singleton and storing session + pending tool checkpoints in Aurora Postgres lets Pod A emit `ApprovalRequiredEvent`, close the SSE stream cleanly, and resume seamlessly on any healthy Pod B (while ABCA pairs `TaskApprovalsTable` with MicroVM `Suspend`/`Resume`).
2. **Cryptographic Digest Binding Checked at Execution Time (Anti-TOCTOU):** Simple boolean flags (`approved = true`) or broad file patterns (`write_path:*`) allow a prompt-injected turn to switch USD 10 into USD 100 or alter a CI workflow after human sign-off. Computing a deterministic SHA-256 `action_digest` over sorted compact JSON (`{tool_name, normalized_args, target_resource, base_state_hash}`) and enforcing atomic `APPROVED -> CONSUMED` (`hmac`-signed token) **inside the executing MCP Gateway / ABCA hook** guarantees single-use integrity and rejects self-approval (`403`) or drifted state (`409`/`403`).
3. **Plugging Real ABCA Security & Concurrency Holes:** Closed Cedar gaps across **both** `Write`/`Edit` (`Agent::Action::"write_file"`) and shell commands (`Agent::Action::"execute_bash"`) for `.github/workflows/*`, aligned `3,600s` gate timeout caps with `7,200s` stranded sweeps (`PENDING -> TIMED_OUT`, failing closed—never auto-approving), and fixed `reconcile-concurrency.ts#L40-L48` to retain `AWAITING_APPROVAL` slots.

![Figure 2 (E5) — Cross-Pod Stateless Pause/Resume & Cryptographic Anti-TOCTOU Gate](./assets/diagrams/u2_fig2.png)
*Figure 2 (E5): Stateless Pod A to Pod B checkpoint handoff, single-use Payment MCP digest verification with upstream idempotency, CI Cedar protection, and concurrency slot retention.*

---

### P2: Tracing What Went Wrong Yesterday at 3:10 PM & Safe Replay

**Plain-English Story:** When someone says *"the AI gave a bad answer at 3:10 pm yesterday,"* engineers need a flight black-box showing every hop—prompt version, memory fetched, tools called, costs spent—and a **flight simulator** to replay that incident without charging real credit cards or opening live Pull Requests.

**What We Found Broken & Fixed:**
- Fixed the live `ObservabilityFacade` crash (`setup_*` vs. `OpenTelemetryProvider._setup_*`), wired `TelemetryMiddleware`, and propagated caller identity + `traceparent` cleanly across gateways and subprocesses (preserving `TRACEPARENT` while stripping `OTEL_PYTHON_*` so repo test suites stay isolated).
- Added a scrubbed, KMS-encrypted S3 Run Ledger (`output_scanner`-style secret scrubbing overcoming ABCA's `4,000/2,000`-char telemetry truncation) indexed by `(user_id, created_at_epoch)` (`RunTraceIndex`) for `O(1)` time-window lookup.
- Enforced `REPLAY_MODE=STUBBED_TOOLS`: replays load pinned prompt/memory snapshots into a worker carrying **zero write IAM permissions**, return recorded tool outputs keyed on `(tool_name, canonical_args_sha256)`, and fail closed (`REPLAY_TOOL_MISS`) if a modified prompt triggers any unrecorded action.

![Figure 3 (P2) — End-to-End W3C Traceability, S3 Run Ledger & Safe Stubbed Replay](./assets/diagrams/u2_fig3.png)
*Figure 3 (P2): Fixing silent telemetry failures, bridging read-only watch/replay logs to full W3C correlation, scrubbed S3 black-box ledgers, and fail-closed stubbed replay.*

---

## Part 3 — Judging AI Solutions, Security Hardening & Reflection (`Update 3`)

### J1: Auditing an AI Tool's 1-Minute Dependency Poller (`3 Decisive Tests`)

When asked to implement dependencies, an AI tool confidently proposed: *"Add a `depends_on` list to each task. Run a scheduled function every minute that scans all tasks and starts any whose dependencies are `COMPLETED`."*

- **What was right:** Declarative `depends_on[]` at intake and retaining a slow periodic sweeper strictly as a recovery backstop.
- **Four reasons shipping it as-written breaks in production:**
  1. *Unbounded `O(N)` table scans:* Scanning `TaskTable` every 60s reads all 90-day historical rows (`100k+` rows), burning DynamoDB RCUs and delaying chained jobs by up to a full minute.
  2. *Overlapping-scan double launches:* At-least-once cron triggers overlap under load; without claim-first atomic CAS (`blocked|ready -> releasing`) + deterministic `Idempotency-Key`, Task B launches twice, double-billing tokens and opening duplicate PRs.
  3. *Conflating `COMPLETED` with accepted code:* In ABCA, `_apply_delivery_gate()` requires a `pr_url` for `create`-strategy coding tasks, yet `sweep-pr-outcomes.ts` confirms tasks reach `TaskStatus.COMPLETED` while the PR is still open—before CI checks run or humans merge (and `build_passed` can still be `false`).
  4. *Silent deadlocks:* Unhandled failures, closed-unmerged PRs, and mutual cycles (`A <-> B`) stall dependents forever.
- **Three executable contract tests (`update3_code/j1_dependency_review/j1_three_tests.test.ts`):** First reproduce each bug on `runFlawedMinuteScanner()`, then prove `onParentEventHardened()` passes (`5,002` reads vs. `1` indexed read; `Promise.all` launching `TASK_B` `1` time instead of `2`; `checks_green`/`merged`/closed-unmerged `CANCELLED` cascades + cycle rejection).

![Figure 1 (J1) — Flawed 1-Minute Dependency Scanner vs. Event-Driven ABCA DAG Engine](./assets/diagrams/u3_fig1.png)
*Figure 1 (J1): Contrast between an O(N) scan-and-pray poller and ABCA's indexed stream/webhook release engine backed by the 3 required tests.*

---

### J2: Auditing & Rewriting an Insecure MCP Billing Tool (`7 Security Tests`)

An AI tool generated `get_invoice(invoice_id)` by letting the LLM pass the API URL, storing a shared admin key inside a repo `.env` file, saving the user's token on the task record, and logging raw request headers on errors.

We identified **6 severe security flaws** and rebuilt the tool on zero-trust boundaries (`update3_code/j2_secure_billing_tool/billing_tool_secure.py`):
1. **Model-built URL (SSRF / Path Traversal — `CRITICAL`):** Prompt injection routes requests to AWS IMDS (`169.254.169.254`) or `../admin`. Fixed via `ValidatedBillingConfig` pinning a static HTTPS host allowlist, rejecting embedded userinfo (`@`), query/fragment parts, unexpected kwargs, and `3xx` redirects, plus strict `^inv_[A-Za-z0-9]{8,32}$` validation.
2. **Shared `.env` Admin Key (`CRITICAL`):** Exposed permanently in git and cloned into sandboxes. Fixed by fetching least-privilege `invoices:read` credentials at runtime from AWS Secrets Manager / Token Vault (`tool-gateway.ts` pattern), explicitly rejecting repo `.env` and admin/write tokens.
3. **User Token Stored on Task Record (`CRITICAL`):** Persisted JWTs expose live user impersonation to dashboards and DB exports. Enforced `sanitize_task_record_write()` to block token fields and JWT/Bearer strings fail-closed.
4. **Raw Error Header Dumping (`HIGH`):** Attackers force `404`/`500` responses to harvest `Authorization`, `Cookie`, and custom headers (`X-Service-Credential`) in logs. Replaced brittle denylisting with strict `_SAFE_LOG_HEADER_ALLOWLIST` in `RedactingAuditLogger`.
5. **Cross-Tenant IDOR / BOLA (`CRITICAL`):** Derived `CallerContext` exclusively from server middleware `ContextVar` (`request_context.py`, `caller_identity.py`) and enforced fail-closed `raw["tenant_id"] == caller.tenant_id`.
6. **Unscrubbed / Unbounded Response (`MED-HIGH`):** Enforced `max_response_bytes`, `timeout_s`, and a minimal 6-field read-only projection.

![Figure 2 (J2) — Insecure AI Tool Exploit Chain vs. Hardened MCP Security Boundary](./assets/diagrams/u3_fig2.png)
*Figure 2 (J2): End-to-end attack chain across the flawed AI snippet vs. zero-trust origin pinning, ContextVar identity, vaulted read-only credentials, allowlisted telemetry, and BOLA enforcement. (Note: the bottom verification banner inside this static PNG shows `6/6` prior to adding `test_7` for negative `ValidatedBillingConfig` checks; the live suite runs `7/7 PASS`.)*

---

### Reflection: Five Specific Things Verified Code Forced Us to Change

1. **`U1`:** `ensure_pr` adopts an existing agent-created PR first rather than always opening one.
2. **`U1`:** `aws_session.py` scoping fails closed only when `AGENT_SESSION_ROLE_ARN` is configured.
3. **`E1`:** Claim-first release locking (`blocked|ready -> releasing`) already exists in ABCA (`orchestration-release.ts`); we had mischaracterized it as new.
4. **`E1`:** The strict base-branch guard falls back to `main` *only* when the predecessor PR actually merged (unblocking squash-merge + branch deletion safely).
5. **`U3`:** I would establish per-workload virtual keys and `workload_type` identity *before* routing both fleets through shared gateways.

---

## Verification Matrix & Honest Scope Boundaries (Defensibility Guide)

What was executed and observed directly vs. where the boundaries intentionally stop:

| Suite / Artifact | Verified Count | Scope & What It Proves (No Overclaims) |
|---|---|---|
| **Update 2 Core (`update2_code/`)** | **`25 / 25` PASS** (`11` TS + `14` Py) | Zero-dependency unit tests across `E1` (`7` TS + `6` Py), `E5` (`2` TS + `4` Py), and `P2` (`2` TS + `4` Py) using in-memory/SQLite stores to verify cycle rejection, race locking, digest binding, slot retention, facade safety, PII scrubbing, and fail-closed replay. |
| **Update 2 Real ABCA Parity** | **`5 / 5` PASS** (`e1_vs_real_abca.test.ts`) | **Directly imports and executes ABCA's actual `.ts` modules** (`orchestration-dag.ts`, `orchestration-reconcile.ts`, `orchestration-base-branch.ts`) when `ABCA_REPO` is set (cleanly skips in CI when external checkout is absent). Documented one intentional delta (`pr_opened` requires a non-empty `branch_name`). |
| **Update 3 (`update3_code/`)** | **`10 / 10` PASS** (`3` TS + `7` Py) | `J1` proves `O(N)` scan vs. indexed `1`-read behavior, overlap double-start vs. atomic single launch, `checks_green`/`merged`/unmerged cascades, and cycle rejection; `J2` proves SSRF, `.env`/admin ban, `TaskTable` token rejection, `_SAFE_LOG_HEADER_ALLOWLIST`, BOLA, payload caps, and config checks against fake stores/transports. |
| **GitHub Actions CI & Pages** | **Green (`0435413`)** | Automated Node 22 + Python 3.12 test workflow (`25` U2 core + `10` U3 passing; `5` `ABCA_REPO` tests cleanly skipped) and GitHub Pages build (`12/12` live `200 OK` HTTP checks across HTML, diagrams, code, and chat logs). |

**Explicitly Disclosed Operational Boundaries (Ready for Deep-Dive Discussion):**
1. **DNS Rebinding on Allowlisted Billing Hosts (`J2`):** URL host allowlisting validates hostname strings at config/request time; defeating DNS rebinding toward private RFC1918/IMDS IPs requires VPC Route53 DNS Firewall / egress-proxy IP checks outside application regexes.
2. **Indirect Script Modification of `.github/workflows/*` (`E5`):** Cedar rules intercept direct `write_file` and command strings containing protected paths; defending against multi-step obfuscation (e.g., running an opaque helper script) requires pairing Cedar with a git pre-commit / post-hook diff gate inside `agent/src/post_hooks.py`.
3. **Why Reference Tests Use In-Memory Harnesses (`U2`/`U3`):** Deploying live AWS DynamoDB, Aurora Postgres, AgentCore MicroVMs, and internal billing endpoints was explicitly out of scope (*"You do not need an AWS account"*); differential testing against ABCA's pure TypeScript modules bridges logic parity without cloud deployment bloat.
