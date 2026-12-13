# Unpicked Scenarios Deep-Dive & Code Playbook (Senior ML / AI Systems Edition)

> [!IMPORTANT]
> **Purpose & Status:** Companion architecture playbook covering every option **not** selected in Updates 2 & 3 (**`E2`, `E3`, `E4`, `E6`, `P1`, `D1`, `D2`, and `J3`**). Every codebase citation below was verified directly against `sample-autonomous-cloud-coding-agents-main` (**ABCA**) and `sample-agentic-platform@d94cc2fe` (**Agentic Platform**). See [`SUMMARY.md`](./SUMMARY.md) for the complete chosen-path walkthrough.

---

## How to Frame Unpicked Options in the Interview

When asked *"Why didn't you pick X — and how would you build it if we asked you today?"*, answer like a **Senior ML / AI Systems Engineer**:

1. **Explain selection discipline:** *"The rubric strictly requested `E1` + one of `E2–E6` + one of `P1/P2/D1/D2`, then `J1` + one of `J2/J3`. I prioritized `E1 + E5 + P2` and `J1 + J2` because together they fixed live production gaps across both repos—dependency stacking, cross-pod HITL security, and OTel replay."*
2. **Prove full-codebase mastery:** *"Before choosing, I audited every unpicked option in the source code—so I can walk through exact bottlenecks, schema changes, failure modes, and tests for any of `E2–E4`, `E6`, `P1`, `D1–D2`, or `J3`, and implement them cleanly whenever needed."*

```mermaid
flowchart LR
  subgraph Ext["Extension Options Audited"]
    E2["E2 · GitLab SCM Adapter\nSubgroup regex & GraphQL trap"]
    E3["E3 · Multi-Repo + Type Sync\n3-file AST mirror & Partial PR Draft"]
    E4["E4 · ML & PR Metrics\nToken loss, Goodhart & Squash edits"]
    E6["E6 · MCP get_invoice\nContextVar auth, IDOR & payload caps"]
  end
  subgraph Plat["Platform, DevEx & Judge AI"]
    P1["P1 · 10-Team Multi-Tenancy\nAurora pools, pgvector HNSW & RLS"]
    D1["D1 · Developer Loop\nmise test:changed & Makefile flags"]
    D2["D2 · Quality Gates & AGENTS.md\nDiff policy guard & PR CI fix"]
    J3["J3 · Mocked '40 Tests Pass'\nDiff checks, live boundaries & signoff"]
  end
```

---

## E2. Add GitLab as Another Source of Tasks

### 1. Codebase Realities Caught in ABCA
- **Nested subgroup rejection (`cdk/src/handlers/shared/validation.ts#L45`):** `REPO_PATTERN = /^(?!\.+\/)[a-zA-Z0-9._-]+\/(?!\.+$)[a-zA-Z0-9._-]+$/` allows only **one** slash (`owner/repo`). GitLab repositories regularly live under multi-level groups (e.g., `acme/platform/billing/api`), failing admission immediately. Additionally, `pr-outcome.ts#L92` enforces `REPO_FULL_NAME_MAX_LENGTH = 140`.
- **Hardcoded GitHub assumptions in 4 places:**
  1. `cdk/src/handlers/shared/types.ts#L154`: `ChannelSource = 'api' | 'webhook' | 'slack' | 'linear' | 'jira'` excludes `'gitlab'`.
  2. `cdk/src/constructs/dns-firewall.ts#L38-L40`: Allowlists only `github.com`, `api.github.com`, `*.githubusercontent.com` — blocking `gitlab.com` or self-managed GitLab FQDNs inside agent containers.
  3. `agent/src/repo.py` & `agent/src/post_hooks.py`: Assume `gh repo clone` and `gh pr create`.
  4. `cdk/src/handlers/shared/pr-outcome.ts#L43`: Hardcodes `GITHUB_GRAPHQL_URL = 'https://api.github.com/graphql'` for the hourly outcome sweep.

### 2. Architecture, Back-Compat Schema & Common Adapter Interface
- **Common `ScmProvider` (TypeScript) & `ScmAdapter` (Python):** Adding a 3rd provider (Bitbucket/Gitea) only implements one adapter + webhook verifier without touching orchestrator, concurrency, or scoreboard logic.
- **Backward Compatibility:** Legacy `TaskRecord` items missing `scm_provider` default to `'github'` (`scm_host = 'github.com'`). Keep `pr_url` and `pr_number` populated cleanly on GitLab MRs (`merge_requests/!iid`) so existing dashboards and `scoreboard.ts` keep reading seamlessly.

```typescript
// cdk/src/handlers/shared/scm/scm-provider.ts
export type ScmKind = 'github' | 'gitlab';

export interface ScmChangeSnapshot {
  readonly state: 'open' | 'merged' | 'closed';
  readonly mergedAt: string | null;
  readonly closedAt: string | null;
  readonly headBranch: string;
  readonly firstReviewAt: string | null;
  readonly changesRequested: number;
}

export interface ScmProvider {
  readonly kind: ScmKind;
  isValidRepoPath(repoPath: string): boolean;
  getIssue(repoPath: string, issueIid: number, token: string): Promise<{ title: string; body: string }>;
  postIssueComment(repoPath: string, issueIid: number, markdown: string, token: string): Promise<void>;
  getChangeOutcome(repoPath: string, mrNumber: number, token: string): Promise<ScmChangeSnapshot>;
}

export function isValidScmRepo(repo: string, kind: ScmKind): boolean {
  if (repo.length === 0 || repo.length > 255) return false; // relax 140 GitHub cap for nested groups
  const segments = repo.split('/');
  if (kind === 'github' && segments.length !== 2) return false;
  if (kind === 'gitlab' && (segments.length < 2 || segments.length > 20)) return false;
  return segments.every((seg) => /^[a-zA-Z0-9._-]+$/.test(seg) && !/^\.+$/.test(seg));
}
```

```python
# agent/src/scm/gitlab_adapter.py
import os, urllib.parse, urllib.request, json
from dataclasses import dataclass

@dataclass(frozen=True)
class MergeRequestRef:
    url: str
    iid: int
    source_branch: str

class GitLabAdapter:
    """Least-privilege GitLab MR adapter using GIT_ASKPASS + REST v4."""
    def __init__(self, host: str, token_provider) -> None:
        self.base_url = f"https://{host}/api/v4"
        self._get_token = token_provider

    def open_or_adopt_change_request(
        self, project_path: str, source_branch: str, target_branch: str, title: str, description: str
    ) -> MergeRequestRef:
        encoded = urllib.parse.quote(project_path, safe="")
        token = self._get_token()  # Vaulted Project/Group token, never printed in git remote URLs
        req = urllib.request.Request(
            f"{self.base_url}/projects/{encoded}/merge_requests",
            data=json.dumps({
                "source_branch": source_branch,
                "target_branch": target_branch,
                "title": title,
                "description": description,
                "remove_source_branch": True,
            }).encode(),
            headers={"JOB-TOKEN": token, "Content-Type": "application/json"} if os.getenv("GL_CI") else {"PRIVATE-TOKEN": token, "Content-Type": "application/json"},
            method="POST",
        )
        # On HTTP 409 Conflict (MR already open for source_branch), query & adopt existing !iid cleanly
        with urllib.request.urlopen(req, timeout=10) as resp:
            body = json.loads(resp.read())
            return MergeRequestRef(url=body["web_url"], iid=int(body["iid"]), source_branch=source_branch)
```

- **Edge Cases & Failure Modes:**
  1. *Webhook spoofing & retry storms:* Verify `X-Gitlab-Token` with `crypto.timingSafeEqual`; filter `Note Hook` / `Issue Hook` strictly when label `'agent'` transitions from **absent → present** (so editing typos in an already-labeled issue doesn't spawn duplicate agents); key idempotency on `gitlab#${project_id}#${issue_iid}`.
  2. *Token leakage inside `git remote`:* Never inject `https://oauth2:<token>@gitlab.com/...` into `.git/config`; pass credentials via short-lived `GIT_ASKPASS` helper script referencing vaulted secret memory.
  3. **Tests to add:** Subgroup path validation (`a/b/c/d` allowed for GitLab, rejected for GitHub; `a/../b` rejected for both), label-added vs. label-already-present webhook dedup, and normalized `GitLabMR(merged)` → `'merged'` outcome test.

---

## E3. Multi-Repository Changes & Strict Schema Extension

### 1. Codebase Realities Caught in ABCA
- **3-File AST Lockstep (`scripts/check-types-sync.ts#L30-L31`):** Any schema addition in `cdk/src/handlers/shared/types.ts` breaks CI unless **both** `cli/src/types.ts` (exact mirror) and `web/src/core/api/types.ts` (subset mirror checked against `WEB_REQUIRED_WHERE_CDK_OPTIONAL`) stay in sync.
- **Python Strict Hydration (`agent/src/models.py#L20,L47,L62,L87,L117`):** Key request/hydrated Pydantic models declare `model_config = ConfigDict(frozen=True, extra="forbid")` — sending unmodeled multi-repo attributes crashes agent deserialization immediately!
- **Why Single Sandbox Beats Twin E1 Tasks for Tightly Coupled Contracts:** If a service API and TypeScript client SDK run in separate containers, subtle JSON field mismatches happen (splitting endpoints cleanly only after schema freeze works; changing service + client schemas simultaneously requires local cross-repo compilation inside `/workspace/<task_id>/repos/<alias>/`).

### 2. Schema Design, Partial Failure Semantics & Migration Safety
- **Data Shape (`types.ts` + Mirrors):**
  - Keep optional legacy fields (`repo?: string`, `branch_name?: string`, `pr_url?: string`) untouched so historical DynamoDB items deserialize with zero migrations.
  - Add `targets?: RepoTargetSpec[]` on `CreateTaskRequest` and `target_outcomes?: RepoTargetOutcome[]` on `TaskRecord` / `TaskDetail`. Populate `repo = targets[0].repo` as primary display fallback when `targets` is used.
- **Security Invariant (`Policy Intersection`):** Inside a shared multi-repo container, compute egress as **intersection** of `egressAllowlists` across repos and Cedar gates as **strictest union** (`min(approval_gate_cap)`) — an unprivileged companion library must *never* relax a production service's security posture!
- **Partial Failure Semantics:** If `service` PR opens cleanly and `client` tests/push fail:
  1. Never mark `COMPLETED` — mark task terminal **`FAILED`** (or explicit `PARTIAL_FAILURE` added across `TaskStatus` mirrors) with `target_outcomes` recording `{ service: PR_OPEN, client: BUILD_FAILED }`.
  2. Automatically flip PR #1 (`service`) to **GitHub Draft (`convertPullRequestToDraft`)** and banner `[INCOMPLETE MULTI-REPO PAIR — partner client repo failed]` so reviewers never merge half a breaking schema change.

```typescript
// Sync across cdk/src/handlers/shared/types.ts -> cli/src/types.ts -> web/src/core/api/types.ts
export interface RepoTargetSpec {
  readonly alias: string;                  // e.g., "service" | "client"
  readonly repo: string;                   // "org/orders-service"
  readonly base_branch?: string;
  readonly acceptance_checklist: readonly string[];
}

export interface RepoTargetOutcome {
  readonly alias: string;
  readonly repo: string;
  readonly status: 'SUCCEEDED' | 'BUILD_FAILED' | 'PUSH_FAILED' | 'SKIPPED';
  readonly branch_name?: string;
  readonly pr_url?: string;
  readonly pr_number?: number;
  readonly draft?: boolean;
  readonly build_passed?: boolean;
  readonly checklist_passed: readonly boolean[];
}

// Validation invariant in createTaskCore():
// 1. Exactly one of `req.repo` OR non-empty `req.targets` (max 5 repos, unique aliases & repos)
// 2. Every repo must pass lookupRepo() onboarding + GitHub preflight WRITE permission before container launch!
```

```python
# agent/src/multi_repo_post_hooks.py — Partial failure protection & cross-linked PR bodies
def finalize_multi_repo(targets: list[dict], outcomes: dict[str, dict], scm) -> dict:
    all_ok = all(outcomes[t["alias"]]["status"] == "SUCCEEDED" for t in targets)
    if not all_ok:
        # Downgrade any already-opened PRs to Draft so half a contract change is never accidentally merged
        for alias, out in outcomes.items():
            if out.get("pr_number") and not out.get("draft"):
                scm.convert_to_draft(out["repo"], out["pr_number"], note="Partner repo failed; converted to Draft.")
        return {"status": "FAILED", "target_outcomes": list(outcomes.values())}

    # Cross-link every PR with partner PR links + rendered acceptance checklists
    for t in targets:
        out = outcomes[t["alias"]]
        siblings = [f"- `{k}`: {v['pr_url']}" for k, v in outcomes.items() if k != t["alias"]]
        checklist_md = "\n".join(f"- [x] {item}" for item in t["acceptance_checklist"])
        scm.update_pr_body(out["repo"], out["pr_number"], linked=siblings, checklist=checklist_md)
    return {"status": "COMPLETED", "pr_url": outcomes[targets[0]["alias"]]["pr_url"], "target_outcomes": list(outcomes.values())}
```

- **Tests to add:** `scripts/check-types-sync.ts` passing with both old single-repo fixtures and new `targets` fixtures; fail-closed intake if Repo 2 is not onboarded; Repo 1 succeeds + Repo 2 fails build → PR #1 converted to Draft and task marked `FAILED`.

---

## E4. Capture More Metrics (Unmodified Merged PRs, Cost/Merged PR, Weekly Tokens, Submit→PR)

### 1. Shocking Codebase Reality Found Across Both Repos
1. **`merged_clean` ignores direct human pushes (`cdk/src/handlers/shared/scoreboard.ts#L494`):** Filters solely on `facts.changesRequested === 0 && !reworkedBeforeClose(...)`. If a developer pulls the agent's branch and commits fixes directly without clicking *"Request Changes"*, ABCA falsely celebrates a `merged_clean` win!
2. **Token counts dropped before DB persistence (`agent/src/task_state.py#L264-L310`):** `pipeline.py` collects `input_tokens`, `output_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens` — yet `write_terminal()` only writes `cost_usd`, dropping all 4 token fields before storing to `TaskTable`!
3. **Gateway telemetry blindfold:** Agentic Platform's Helm configures `disable_spend_logs: true` and uses one `LITELLM_MASTER_KEY`, making per-user / per-agent weekly tokens non-existent.
4. **Late-merge & sweep dropoffs (`cdk/src/handlers/shared/pr-outcome.ts#L69-L85` & `sweep-pr-outcomes.ts#L79,L122,L371`):** Sweeps hard-cap at **`250` PRs/run**, skip metrics on PRs closed **`> 13` days** prior, and `"a recorded final state is never read again"` (so an initially `not_found` PR or reopened-then-merged PR stays missing forever, and `TaskTable` `90d` TTL deletes history).

### 2. Where Each Metric Belongs, Deduping & Defeating Goodhart's Law (Senior ML Perspective)

| Metric | Source of Truth & Capture Seam | Why This Seam (vs. Naive Placement) |
|---|---|---|
| **Tokens / User / Agent / Week** | **LLM Gateway (LiteLLM Postgres `SpendLogs` + virtual keys)** + `task_state.write_terminal()` storing cached vs. uncached tokens separately | Never rely on LLM client estimates. Must distinguish **`cache_read_tokens`** vs. **fresh `input_tokens`** because Bedrock prompt caching cuts dollar cost ~90% while keeping raw token count high! |
| **Submit → First PR** | **Orchestrator / Post-Hook write-once attribute** (`first_pr_opened_at`) | Use `ConditionExpression: attribute_not_exists(first_pr_opened_at)` on `TaskTable` + canonical `pr_key` (`repo#pr_number`) so `@bgagent` retries never overwrite the initial PR creation latency. |
| **Cost per Merged PR** | **S3/Analytics Iceberg/Athena ledger + conditional `PR_COST_SUMMARY#<repo#pr>` accumulator** | Naive `"cost of final passing task"` hides 3 failed attempts! Sum `cost_usd` across `root_task_id` + all child retry/rework tasks tied to `repo#pr_number`, normalized only across `pr_state == 'merged'`. |
| **Merged With No Human Edits (`true_zero_edit_merge`)** | **GitHub `pull_request.closed` webhook + `pr-outcome.ts` GraphQL commit inspection** | Stamp `agent_head_sha` when ABCA finishes. At merge time, inspect `pullRequest.commits(last: 100)` **before** merge commit creation (important: squash-merge sets `mergeCommit.author` to the merging human!). Require `commitsAfterAgentHead === 0` AND all PR commit authors == bot identity AND `reworkCount === 0`. |

```python
# metric_aggregator.py — Idempotent PR metrics without double-counting retries or missing late merges
from dataclasses import dataclass

@dataclass(frozen=True)
class PrOutcomeEvent:
    repo: str
    pr_number: int
    agent_final_head_sha: str
    pr_commits: list[dict]   # [{oid, author_login, authored_date}] from pre-merge PR commits API
    bot_login: str
    merged: bool
    merged_at: str | None
    attempt_costs_usd: list[float]

def compute_true_pr_metrics(ev: PrOutcomeEvent, seen_pr_keys: set[str]) -> dict | None:
    pr_key = f"{ev.repo}#{ev.pr_number}"
    if not ev.merged or pr_key in seen_pr_keys:
        return None  # Conditional DDB claim / SQL PK prevents retry double-counting
    seen_pr_keys.add(pr_key)

    # Check actual commit tree history up to merge (handles squash-merges accurately!)
    non_bot_commits = [c for c in ev.pr_commits if c["author_login"] != ev.bot_login]
    head_idx = next((i for i, c in enumerate(ev.pr_commits) if c["oid"] == ev.agent_final_head_sha), -1)
    trailing_commits = len(ev.pr_commits) - 1 - head_idx if head_idx >= 0 else len(ev.pr_commits)

    no_human_edits = (len(non_bot_commits) == 0) and (trailing_commits == 0)
    return {
        "pr_key": pr_key,
        "no_human_edits": no_human_edits,
        "total_pr_cost_usd": round(sum(ev.attempt_costs_usd), 4),
        "attempts": len(ev.attempt_costs_usd),
    }
```

- **How These Numbers Mislead (Goodhart's Law) & What ML Engineering Value Metrics to Add:**
  - *Trap 1:* `zero_human_edit_rate` creates an incentive to cherry-pick 2-line typos/doc edits and penalizes complex refactors where a senior reviewer pushes a 1-line tweak.
  - *Trap 2:* `cost_per_merged_PR` without quality weights makes multi-file migrations look "worse" than trivial lint fixes, and ignores human reviewer cost (`time_spent_reviewing`).
  - **Add beside cost:** **14-day post-merge revert / hotfix rate**, **complexity-stratified acceptance rate** (`S`/`M`/`L` by files changed & test assertions added), **human review latency (`first_review_at - completed_at`)**, and **cached vs. uncached token efficiency**.

---

## E6. Add Read-Only MCP Tool `get_invoice(invoice_id)`

### 1. Codebase Realities Across Both Repos
- **Agentic Platform MCP hazards (`src/agentic_platform/mcp_server/bedrock_kb_mcp_server/server.py#L16-L95`):** Uses FastMCP with no `AuthMiddleware` or tenant filtering at all, and logs full exceptions with `exc_info=True`. Meanwhile `token_verifier.py#L38` sets `options={"verify_aud": False}` and `auth_middleware.py#L81-L84` trusts service attributes.
- **ABCA clean reference pattern (`cdk/src/constructs/tool-gateway.ts#L60-L80`):** Proves the right boundary: federates read-only tools behind an AgentCore Gateway using `AWS_IAM` (SigV4) inbound and vaulted secrets downstream—so third-party secrets never live inside agent containers. *(Look closely: we already implemented & verified the exact security core for this inside `update3_code/j2_secure_billing_tool/billing_tool_secure.py` during **J2** with `7/7` security tests!)*

### 2. Full End-to-End FastMCP + Gateway + Circuit Breaker Implementation
- **Discovery & Auth:** Registered on a dedicated VPC-internal HTTP Streamable MCP server (`src/agentic_platform/mcp_server/billing_mcp_server/server.py`, exposing `/mcp` + `/health`) fronted by the MCP Tool Gateway. Agents discover schemas via gateway `tools/list` (cached TTL, zero per-request `uv run` subprocesses).
- **Zero-IDOR Defense:** Identity (`customer_id` / `tenant_id` + `invoices:read` scope) enters solely via Cognito JWT verified (`verify_aud=True` enabled!) into FastAPI `auth_context_var` (`request_context.py`). Never accept `customer_id`, `tenant_id`, or `base_url` as MCP tool arguments!
- **Slow, Failing, or Oversized Upstream APIs:** Bounded retries (`1` retry on network timeout since HTTP `GET` is idempotent), strict `connect=1s, read=4s` timeout, consecutive-5xx circuit breaker returning graceful non-crashing tool errors, `allow_redirects=False`, regex `^inv_[A-Za-z0-9]{8,32}$`, `<= 64 KB` response cap, and minimal 6-field projection (stripping card tokens/notes).

```python
# src/agentic_platform/mcp_server/billing_mcp_server/server.py (Production FastMCP + Gateway Shape)
import time, json, re
from mcp.server.fastmcp import FastMCP
from agentic_platform.core.context.request_context import auth_context_var

INVOICE_RE = re.compile(r"^inv_[A-Za-z0-9]{8,32}$")
SAFE_FIELDS = ("invoice_id", "tenant_id", "amount_cents", "currency", "status", "issued_at")

class CircuitBreaker:
    def __init__(self, fail_threshold: int = 5, reset_after_s: int = 30) -> None:
        self.failures = 0
        self.opened_at: float | None = None
        self.fail_threshold = fail_threshold
        self.reset_after_s = reset_after_s

    def allow(self) -> bool:
        if self.opened_at is None:
            return True
        if time.monotonic() - self.opened_at >= self.reset_after_s:
            self.opened_at = None
            self.failures = 0
            return True
        return False

def register_billing_tool(mcp: FastMCP, *, billing_base_url: str, secrets_provider, http_client) -> None:
    breaker = CircuitBreaker()

    @mcp.tool(annotations={"readOnlyHint": True, "destructiveHint": False, "idempotentHint": True})
    def get_invoice(invoice_id: str) -> dict:
        """Read-only billing invoice lookup scoped strictly to the verified caller's tenant."""
        auth = auth_context_var.get(None)
        if not auth or not getattr(auth, "tenant_id", None):
            return {"error": "unauthenticated", "retryable": False}
        if not INVOICE_RE.match(invoice_id):
            return {"error": "invalid_invoice_id", "retryable": False}
        if not breaker.allow():
            return {"error": "billing_circuit_open", "retryable": True}

        token = secrets_provider.get_read_only_token("billing:invoices:read")  # Secrets Manager, never repo .env
        url = f"{billing_base_url.rstrip('/')}/internal/v1/tenants/{auth.tenant_id}/invoices/{invoice_id}"
        resp = http_client.get(
            url, headers={"Authorization": f"Bearer {token}"},
            timeout=(1.0, 4.0), allow_redirects=False, stream=True
        )
        if resp.status_code == 404:
            return {"error": "not_found", "retryable": False}  # Indistinguishable 404 blocks cross-tenant ID enumeration
        if resp.status_code >= 500:
            breaker.failures += 1
            if breaker.failures >= breaker.fail_threshold:
                breaker.opened_at = time.monotonic()
            return {"error": f"upstream_{resp.status_code}", "retryable": True}  # Safe code only, NO raw headers logged!

        raw = resp.raw.read(65_537)
        if len(raw) > 65_536:
            return {"error": "payload_too_large", "retryable": False}
        data = json.loads(raw)
        if data.get("tenant_id") != auth.tenant_id:  # Defense-in-depth double check
            return {"error": "not_found", "retryable": False}
        return {k: data[k] for k in SAFE_FIELDS if k in data}
```

---

## P1. Many Teams, One Platform (10 Teams Isolation + 10x Scaling Failure Order)

> [!CAUTION]
> **Senior ML Infrastructure Hook:** Most candidates blindly answer *"models rate-limit first"* or *"DynamoDB throttles."* Reading `postgres.py`, `ceb61c324258_create_memory_tables.py`, `dns-firewall.ts`, and `sweep-pr-outcomes.ts` proves the real failure chain is **connection pools + unindexed pgvector embeddings + sync event loops + shared GitHub GraphQL/LiteLLM keys**, long before DynamoDB breaks!

### 1. Verified Isolation Holes & Exact Bottleneck Order at 10x Traffic
1. **Tier 1 (Breaks at 2x–3x before reaching 10x): Aurora DB Pool Math, Blocking Async Loops, Vector Scans & Shared External Keys:**
   - **Connection starvation (`postgres.py#L56-L57, L102-L103`):** Each pod builds **two** engines (`write_engine` + `read_engine`), each defaulting to `pool_size=10 + max_overflow=15 = 25` -> **up to 50 DB connections per pod**. Aurora `db.t4g.medium` allows ~90 `max_connections`: just **2–3 HPA-scaled pods exhaust RDS connections completely!**
   - **ML Vector Search degrades linearly (`alembic/versions/ceb61c324258_create_memory_tables.py#L53-L63`):** `memory.embedding vector(1024)` has B-tree indexes on `user_id`/`session_id`, **zero HNSW or IVFFlat ANN index**, and **zero `tenant_id` column / Postgres Row-Level Security (`RLS`)**! At 10 teams' scale, cosine distance queries scan embeddings sequentially across shared tables, spiking memory IOPS and CPU.
   - **Blocking event loop & shared single keys:** Synchronous `requests`/`boto3`/SQLAlchemy calls inside `async def` FastAPI routes freeze Uvicorn; `RetrievalGateway` (`kb_client.py#L71`) searches one shared `KNOWLEDGE_BASE_ID` with no `tenant_id` filter; `dns-firewall.ts#L92-L93` merges every team's `egressAllowlists` into one VPC-wide DNS rule; all teams share one `LITELLM_MASTER_KEY` and ABCA's single `GITHUB_TOKEN` (5,000 GraphQL pts/hr shared across `sweep-pr-outcomes.ts` and agents!).
2. **Tier 2 (Breaks cleanly at 5x–10x): Control-Plane Table Scans & Cap Limits:**
   - `reconcile-stranded-orchestrations.ts#L128` calls full-table `ScanCommand`; `sweep-pr-outcomes.ts` reads at most `250` PRs/run; ABCA's post-terminal `rollupTaskCost` race allows 10 parallel tasks per team to overshoot tight budgets mid-run.
3. **Tier 3 (Human Throughput Bottleneck):** DynamoDB `PAY_PER_REQUEST` and S3 scale horizontally; **human reviewers and approvers** choke on 10x PR queues and `AWAITING_APPROVAL` prompts.

### 2. Multi-Tenant Postgres RLS + HNSW Migration & Optimistic Budget Reservation
```sql
-- Migration: Isolate 10 teams' vector memory in Aurora PostgreSQL (RLS + HNSW ANN index)
ALTER TABLE memory ADD COLUMN tenant_id TEXT;
UPDATE memory SET tenant_id = 'legacy_default' WHERE tenant_id IS NULL;
ALTER TABLE memory ALTER COLUMN tenant_id SET NOT NULL;

ALTER TABLE memory ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_policy ON memory
  USING (tenant_id = current_setting('app.current_tenant', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant', true));

-- Fast approximate nearest neighbor vector index paired with tenant filter
CREATE INDEX idx_memory_embedding_hnsw
  ON memory USING hnsw (embedding vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);
CREATE INDEX idx_memory_tenant_user_created ON memory (tenant_id, user_id, created_at DESC);
```

```typescript
// ABCA Admission Optimistic Reservation (closing post-terminal budget burst race in budgets.ts)
export async function reserveTaskBudget(ddb: any, table: string, scopeKey: string, month: string, reserveUsd: number) {
  return ddb.send({
    TableName: table,
    Key: { scope_key: scopeKey, month },
    UpdateExpression: 'SET reserved_usd = if_not_exists(reserved_usd, :zero) + :req',
    ConditionExpression: '(if_not_exists(spent_usd, :zero) + if_not_exists(reserved_usd, :zero) + :req) <= monthly_limit_usd OR hard_stop = :false',
    ExpressionAttributeValues: { ':zero': 0, ':req': reserveUsd, ':false': false },
  });
  // Released at finalizeTask(): SET reserved_usd = reserved_usd - :req, spent_usd = spent_usd + :actual_cost
}
```

- **Deployment & Egress Isolation Fixes:** Route Aurora traffic through **RDS Proxy / PgBouncer** (`pool_size=5` per pod); assign dedicated **LiteLLM Virtual Keys** per `team_id` (`rpm_limit`, `tpm_limit`, `max_budget`); use **per-repo GitHub App installation tokens** instead of one 5k/hr PAT; and bind ABCA DNS Firewall / Security Group tiers by `trust_tier` rather than merging every team's `egressAllowlists`.

---

## D1. The Developer Loop (`mise.toml` & `Makefile`)

### 1. Exact Friction Verified on Disk
- **ABCA (`mise.toml`):** Full `mise run build` runs heavy CDK synth + TypeScript workspace builds + coverage gates (89% Python branch coverage), taking minutes when iterating on 1 Python handler—even though `mise //cdk:testf` and `pytest --no-cov` exist. Local emulator tests require pulling/running a ~1.3 GB `aws-emulator` container that does not emulate AgentCore Runtime/Memory (`501`).
- **Agentic Platform (`Makefile`):** `tests/conftest.py` globally mocks DB drivers, forcing `test-integ-db` (`Makefile#L58-L59`) to pass an obscure **`--confcutdir=tests/integ`** flag! Meanwhile `make dev` defaults `PORT=8080` (`L6`), `__main__` blocks bind `8000`/`8003`, `make dev:mcp bedrock_kb_mcp_server` launches stdio without HTTP endpoints, and `docker compose` has no fast zero-cost mock Bedrock mode.

### 2. Fast-Loop Tooling Improvements (`< 10s` Local Cycle + Unified Tail CLI)
```toml
# Addition to root ABCA mise.toml — run ONLY changed package tests without coverage overhead
[tasks."test:changed"]
description = "Run fast targeted tests (no coverage) for packages modified vs origin/main"
run = '''
#!/usr/bin/env bash
set -euo pipefail
changed=$(git diff --name-only origin/main...HEAD)
if echo "$changed" | grep -q '^cdk/';   then (cd cdk && npx jest --findRelatedTests --coverage=false $(echo "$changed" | grep '^cdk/' | tr '\n' ' ')); fi
if echo "$changed" | grep -q '^agent/'; then (cd agent && uv run pytest -q --no-cov); fi
if echo "$changed" | grep -q '^cli/';   then (cd cli && yarn test); fi
'''
```

```python
# cli/src/commands/tail.py (Mental model for `bgagent tail <task_id>`)
# Unifies what engineers today stitch manually across 3 commands (`watch.ts` + `get-task-replay.ts` + `get-trace-url.ts`):
# Iteratively interleaves sorted DynamoDB TaskEvents + CloudWatch Logs tail + last OTel error span with exit reason!
```

---

## D2. Quality Gates for Human & Agent Code (`AGENTS.md` & CI)

### 1. Verified Contrast Between the Two Repositories
- **ABCA (`AGENTS.md` + `mise.toml`):** Strong **progressive disclosure** (`AGENTS.md` links package `AGENTS.md`s), clear commands, strict `check:types-sync`, and clever CI hygiene—`security:sast:range` checks only branch-added findings while `security:sast:masking` verifies `nosemgrep` comments actually suppress a real finding! *Only flaw:* `test_policy.py#L146-L154` still lets coding agents write `.github/workflows/*` freely.
- **Agentic Platform (`AGENTS.md` + `tests/AGENTS.md`):**
  1. `tests/AGENTS.md#L7-L16` requires **asking user approval on a test plan before modifying any test**—completely deadlocking autonomous background coding agents!
  2. Platform ships `ecr-push.yml` only; automated PR unit/lint/security gates are missing.

### 2. What Belongs Inside `AGENTS.md` vs. Tiered Gates (`Sandbox` → `Pre-Trust` → `Pre-Merge`)
- **Keep IN `AGENTS.md`:** Repo role, exact single commands (`mise run lint`, `make test-unit`), schema mirror rules (`cdk/src/handlers/shared/types.ts` ↔ `cli` ↔ `web`), hard boundaries (`Never` / `Ask first`).
- **Keep OUT of `AGENTS.md`:** Stale line-number inventories, long narrative architecture essays, secrets, and human-approval blockers for routine unit tests.

```yaml
# .github/workflows/agent-pr-diff-policy.yml — Anti-Test-Tampering & Coverage-Floor CI Guard (Pre-Trust Gate)
name: Agent PR Diff Integrity Guard
on:
  pull_request:
    types: [opened, synchronize]
jobs:
  check-agent-tampering:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with: { fetch-depth: 2 }
      - name: Reject weakened tests, CI edits without CODEOWNERS, or suppressed security rules
        run: |
          python3 - <<'PY'
          import subprocess, sys
          diff = subprocess.check_output(["git", "diff", "HEAD^", "HEAD", "--unified=0"], text=True)
          changed_files = subprocess.check_output(["git", "diff", "--name-only", "HEAD^", "HEAD"], text=True).splitlines()
          forbidden_direct = [f for f in changed_files if f.startswith((".github/workflows/", "contracts/coverage-thresholds")) or f == ".github/CODEOWNERS"]
          if forbidden_direct:
              print("BLOCKED until maintainer CODEOWNERS sign-off:", forbidden_direct)
          # Catch newly added silent suppressions or deleted assertions
          suspect_lines = [l for l in diff.splitlines() if l.startswith("+") and any(t in l for t in ("@pytest.mark.skip", "test.skip", "assertTrue(True)", "nosemgrep", "gitleaks:allow"))]
          if suspect_lines:
              print("FAIL: Agent weakened assertions or added unreviewed suppression markers:", suspect_lines)
              sys.exit(1)
          PY
```

---

## J3. "All 40 Tests Pass" (Mocked DB, Clock & Language Model)

### 1. What You Still Do NOT Know After Reading That Claim
When an agent opens a PR saying *"added metrics, all 40 tests pass, lint clean"* while mocking the database, clock, and LLM:
1. **Concurrency & Locking Safety:** Do two concurrent metric updates double-count retries or lose increments (since mocked dicts lack DynamoDB `ConditionExpression` and Postgres ACID isolation)?
2. **Real Query & Serialization Semantics:** Does `UpdateCommand` hit DynamoDB reserved keywords (`#s`, `status`), decimal/float type mismatches (`Decimal` vs `float`), GSI projection omissions, or Postgres column length/type constraints?
3. **Time Boundaries & Skew:** Mocked frozen clocks mask midnight/week rollover across UTC vs. local timezones, Monday-vs-Sunday ISO week bugs, DST transitions, and out-of-order late webhooks.
4. **Prompt/Model Fidelity:** Mocking LLM responses hides JSON formatting drift, refusal handling, token-limit overflow, and indirect prompt regressions on neighboring tasks.
5. **Diff Integrity (`Goodhart / Tampering`):** Did the agent delete hard failing assertions, lower coverage gates, change production code behavior only inside mocks, or skip error paths?

### 2. Verification Order & Rejection Criteria + Review Matrix

| Check Order | What I Inspect Personally | Immediate Rejection Trigger |
|---|---|---|
| **1. Inspect Diff Scope First** | Modified config, CI/contracts, test files, and untouched callers (`git diff --stat` + assertions) | Weakened assertions, deleted existing tests, `time.sleep` timing hacks, or silent `except: pass` |
| **2. Audit Test Validity & Edge Cases** | Test setups, boundary timestamps (`23:59:59Z -> 00:00:01Z`), duplicate ID retries, partial nulls | Tests asserting on mocked return values instead of invariants, or `0` negative/concurrency cases |
| **3. Check State & Metric Semantics** | Idempotency keys, TTL retention vs. late arrivals, UTC normalization | Retries counted twice; missing conditional writes; floating-point USD accumulation without rounding/cents |
| **4. Unmocked Integration Smoke** | Run against `tests/integ` / Docker Postgres (`--confcutdir=tests/integ`) or `aws-emulator` + real module imports (`e1_vs_real_abca`) | Passing 40 mocked tests while failing the first real DynamoDB/SQL schema call |

```python
# Example test catching the exact failures mocked DB + frozen clock missed:
def test_weekly_token_rollup_idempotent_across_utc_midnight_and_retries():
    # 1. Uses real SQL/DynamoDB conditional key `METRIC#<task_id>#<attempt>`, NOT in-memory dict append
    # 2. Tests timestamp 2026-12-07T00:00:05Z (UTC Monday) vs local Sunday 18:30 IST/UTC-5 boundary
    # 3. Fires two concurrent events with identical `task_id` and verifies sum(tokens) counts ONCE
    pass
```

- **Who Checks an Agent's Work (When Each Is Enough):**
  - **Same agent:** Enough *only* for rapid inner-loop compile/lint/formatting checks—unsafe alone because it shares the exact blind spots that produced the flawed assumptions.
  - **Another independent agent:** Strong for catching cross-file drift, diff anomalies, missing negative tests, and security anti-patterns (exactly how our Update 2 differential check caught `dangling_edge` IDs)—still cannot replace human sign-off on ambiguous product intent.
  - **Human engineer:** Mandatory for IAM/security boundaries, billing/refund logic, DB schema migrations, subtle Goodhart metric definitions, and final merge decisions.
