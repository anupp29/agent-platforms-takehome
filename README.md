# Physarum Software — Agent Platforms & Background Coding Agents

Code-verified architectural analysis, extensions (`E1 + E5 + P2`), AI-solution audits (`J1 + J2`), and runnable test suites for the **Physarum Software** take-home assignment across `aws-samples/sample-autonomous-cloud-coding-agents` (**ABCA**) and `aws-samples/sample-agentic-platform@d94cc2fe` (**Agentic Platform**).

---

## Live Reports (GitHub Pages)

> **Direct Portal:** [`anupp29.github.io/agent-platforms-takehome/`](https://anupp29.github.io/agent-platforms-takehome/) *(clean responsive HTML with click-to-zoom high-res diagrams and print/A4 CSS)*

| Part | Topics Covered | Web Report | Verified Code Bundle |
|---|---|---|---|
| **Overview** | Executive Summary & Verification Matrix | [`index.html`](https://anupp29.github.io/agent-platforms-takehome/) | — |
| **Update 1** | **U1** (ABCA end-to-end), **U2** (Agentic Platform), **U3** (Shared Control Plane) | [`update-1.html`](https://anupp29.github.io/agent-platforms-takehome/update-1.html) | Architectural walkthrough |
| **Update 2** | **E1** (DAG Dependencies), **E5** (HITL & Digest Binding), **P2** (OTel Tracing & Replay) | [`update-2.html`](https://anupp29.github.io/agent-platforms-takehome/update-2.html) | [`update2_code/`](./update2_code/README.md) (`25/25` + `5/5` real-ABCA) |
| **Update 3** | **J1** (Poller Critique & 3 Tests), **J2** (Zero-Trust Billing Tool), Reflection | [`update-3.html`](https://anupp29.github.io/agent-platforms-takehome/update-3.html) | [`update3_code/`](./update3_code/README.md) (`10/10`) |

### Sanitized AI Chat Logs & Attribution Notes (`chat_logs/`)

- **Per-Update Chat Logs:** [Update 1 (`#1–#16`)](./chat_logs/Chat_Log_Update_1_Understanding_the_Platforms.md) · [Update 2 (`#17–#28`)](./chat_logs/Chat_Log_Update_2_Extending_the_Platforms.md) · [Update 3 & Differential Audit (`#35–#44`)](./chat_logs/Chat_Log_Update_3_Judging_AI_Solutions.md)
- **Full Session & Attribution Guide:** [Clarified Combined Transcript](./chat_logs/Sanitized_Raw_AI_Chat_Transcript.md) · [Unedited Verbatim Original (`_ORIGINAL`)](./chat_logs/Sanitized_Raw_AI_Chat_Transcript_ORIGINAL.md) · [Engineering Reasoning & Insights Notes](./chat_logs/Engineering_Reasoning_And_Insights_Notes.md)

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
`e1_vs_real_abca.test.ts` imports ABCA's actual `orchestration-dag.ts`, `orchestration-reconcile.ts`, and `orchestration-base-branch.ts` directly (cleanly skipped when `ABCA_REPO` is unset):

```bash
git clone https://github.com/aws-samples/sample-autonomous-cloud-coding-agents
ABCA_REPO="$PWD/sample-autonomous-cloud-coding-agents" \
  node --experimental-strip-types --test update2_code/e1_dependencies/e1_vs_real_abca.test.ts
```

### 2. Update 3 Suite (`10` tests)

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
├── assets/diagrams/            # Lossless-optimized PNG figures (u1..u3)
├── chat_logs/                  # Sanitized AI chat transcripts (U1–U3 splits, clarified + original) & notes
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
3. The portal and all three HTML reports will be live within ~30–60 seconds at `https://anupp29.github.io/agent-platforms-takehome/`.
