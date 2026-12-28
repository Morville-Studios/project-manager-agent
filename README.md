# Project Manager Agent (AI-BOX Automated SDLC Orchestrator)

A GitHub-first, security-enforced local AI Software Development Lifecycle (SDLC) orchestration platform built for **AI-BOX**. An external AI or human lead architect defines requirements and sprint backlog items in GitHub Organization Project #1, while locally hosted Temporal workflows and loopback Ollama (`Qwen`) role workers decompose, implement in disposable workspaces, test, review (`QA` + `Security`), and stage cryptographically bound `SEC-002` WebAuthn passkey deliveries—with zero paid cloud fallback.

**Verification Status:** Local end-to-end orchestration, Temporal SDK Worker & Ready-queue auto-polling, isolated git execution, multi-role local `Qwen` inference, `SEC-002` WebAuthn passkeys, `SEC-001` containment gate, `GOV-002` clean-PR merge gate, `GOV-003`/`GOV-007` revision-bound review audit store, `GOV-005`/`GOV-006` deterministic CI policy, and `morville-agent-developer` TPM2 broker (`#31`, `#43`) are implemented and test-verified. Live remote Project #1 mutations via `morville-agent-planner` (`6262730`) and live GitHub App keys for `qa`, `security`, and `integrator` remain owner-provisioned gates.

---

## Architecture & End-to-End SDLC Flow

```text
GitHub Org Project #1 (8 Columns) / Ticket Planning
        │
        ▼  (Continuous Ready-Queue Watcher + SQLite WAL Deduplication)
Self-Hosted Temporal Server (:7233 gRPC / :7243 HTTP / :8233 Web UI)
        │  @temporalio/worker (coordinatedIssueWorkflow & boardReconciliationWorkflow)
        ▼
Local AI-BOX Multi-Role Pipeline (Loopback Ollama 127.0.0.1:11434 · Qwen 27B)
  1. local_architect ──► Decomposes untrusted ticket into bounded tasks
  2. developer       ──► Edits inside disposable git clone (protected paths blocked)
  3. isolated tests  ──► Runs real `npm test` inside disposable clone
  4. qa (6264356)    ──► Independent revision-bound functional audit ( corrective retry on FAIL )
  5. security (6264385)► Independent revision-bound security audit (review-audit.sqlite)
        │
        ▼  (Generates reproducible `git format-patch` + SHA-256 patchDigest)
SEC-002 WebAuthn Passkey Gate (:8787 Command Center UI)
  ──► Owner approves exact canonical actionHash (repo, issue, commitSha, patchDigest, operation)
  ──► Atomic single-use SQLite WAL consumption -> branch/PR delivery & GOV-002 squash merge gate
```

---

## Quickstart on AI-BOX

### 1. Preflight & Diagnostics
```bash
npm ci
npm run setup:check
npm test
npm run policy:check
```

### 2. Launch the Full Automated SDLC Command Center (`http://localhost:8787`)
```bash
npm start
```
`npm start` (`scripts/pm-dashboard.mjs`) automatically:
- Starts or connects to the local self-hosted Temporal Server container (`127.0.0.1:7233`, Web UI at `http://127.0.0.1:8233`).
- Launches the embedded `@temporalio/worker` (`taskQueue: pma-coord`) connected to loopback Ollama (`127.0.0.1:11434`).
- Registers a durable **`projectConnectionWorkflow`** inside Temporal (`pma-project-conn-<type>-<owner>-<number>`, [scripts/project-connection.mjs](scripts/project-connection.mjs)) that owns the synced GitHub Project connection (`orgs/<org>/projects/<N>` or `users/<user>/projects/<N>` + target `owner/repo` + local workspace), supports live Temporal Queries & Signals (`getProjectConnectionState`, `updateProjectConnection`, `triggerImmediateSync`, `pauseProjectConnection`), and continuously orchestrates `Ready` tasks from GitHub.
- Serves the unified **GitHub Project Connection Configurator**, **8-Column Kanban Board**, **Ticket Planner**, **Live Patch Diff Viewer**, **QA & Security Audit Store**, **SEC-001 Emergency Halt / Containment Monitor**, and **SEC-002 WebAuthn Passkey Enrollment & Approval UI** at `http://localhost:8787`.

### 3. Key CLI Commands

| Command | Purpose |
| --- | --- |
| `npm start` | Start full SDLC Command Center (`:8787`), Temporal Docker runtime, Temporal SDK Worker, and Ready auto-poller |
| `npm test` | Run all automated unit, broker isolation, governance, WebAuthn, Temporal, and E2E pipeline tests |
| `npm run policy:check` | Deterministically validate Conventional Commits, issue traceability (`GOV-005`), public `AI-BOX` hygiene (`#18`), and protected paths |
| `npm run reconcile:plan` | Run automated Project #1 card separation & `local_architect` reconciliation (`scripts/board-reconcile.mjs`) |
| `npm run temporal:up` / `temporal:status` | Start or inspect the local Temporal Server container (`127.0.0.1:7233` / `:7243` / `:8233`) |
| `npm run temporal:worker` / `temporal:poll` | Run standalone `@temporalio/worker` or single Ready-queue dispatch poll |
| `npm run coordinator:run -- --issue <N>` | Execute one coordinated `Architect -> Dev -> Test -> QA -> Security -> SEC-002` run from CLI |
| `npm run coordinator:daemon` | Run bounded single-instance background polling daemon (`scripts/pm-daemon.mjs`) |
| `npm run setup:broker-check` | Run automated unprivileged credential broker isolation checks |
| `npm run setup:broker-deploy` | Owner-operated `systemd` root-owned dummy deployment & network-denial verification (`SEC-003`) |
| `npm run setup:broker-planner` | Owner-operated `systemd` TPM2 provisioning & read-only Project #1 check for `morville-agent-planner` (`6262730`) |
| `npm run setup:broker-ticket` | Owner-operated assigned-ticket developer communication via `morville-agent-developer` (`6264319`) |

---

## Security & Governance Controls

| Control / Decision | Implementation | Enforcement Boundary |
| --- | --- | --- |
| **Threat Model (`T01`–`T12`)** | [docs/security/threat-model.md](docs/security/threat-model.md) | All issues, PRs, comments, board statuses, and LLM outputs are untrusted data, never authority |
| **`SEC-001` Contributor Containment** | [scripts/governance-gates.mjs](scripts/governance-gates.mjs) | Immutable owner immunity (`adonisv79` / ID `8624038`), spoof detection, AI suspicions flag PRs only, emergency system halt on suspected owner compromise |
| **`SEC-002` Passkey Action Binding** | [scripts/sec002-auth-core.mjs](scripts/sec002-auth-core.mjs), [scripts/sec002-auth-server.mjs](scripts/sec002-auth-server.mjs) | Self-hosted WebAuthn (`ES256`/`EdDSA`, `UV=1`, `signCount`), SHA-256 `actionHash` + `patchDigest`, atomic single-use SQLite consumption |
| **`SEC-003` Credential Isolation** | [scripts/credential-broker.mjs](scripts/credential-broker.mjs), [scripts/broker-deploy.sh](scripts/broker-deploy.sh) | `systemd-creds` (`host+tpm2`), `DynamicUser=yes`, `IPAddressAllow` pinned to GitHub API IPs, mandatory token revocation |
| **`GOV-002` Clean-PR Merge Gate** | [scripts/governance-gates.mjs](scripts/governance-gates.mjs) | Squash-only (`morville-agent-integrator`, `6264417`), requires exact-`headSha` CI + policy + QA (`6264356`) + Security (`6264385`) + active `SEC-002` grant |
| **`GOV-003` & `GOV-007` 5-App Separation** | [scripts/review-audit-store.mjs](scripts/review-audit-store.mjs) | Distinct App IDs (`6262730`, `6264319`, `6264356`, `6264385`, `6264417`), secret redaction, cross-role impersonation blocked, append-only retest history |
| **`GOV-005` & `GOV-006` Hybrid CI** | [scripts/policy-check.mjs](scripts/policy-check.mjs), [.github/workflows/ci-policy.yml](.github/workflows/ci-policy.yml) | Enforces Conventional Commits, existing `#N` reference, ban on auto-closing keywords, and protected-path owner review flags |
| **`GOV-008` & `GOV-009` Board & Team Coord** | [scripts/planner-broker.mjs](scripts/planner-broker.mjs), [scripts/board-reconcile.mjs](scripts/board-reconcile.mjs), [scripts/pm-coordinator.mjs](scripts/pm-coordinator.mjs) | Separates PR cards from issue milestones, refuses owner `gh` CLI mutation fallbacks on reconciliation, excludes `#54`/`#56` from coding dispatch |

---

## Cost & Resource Policy

- **Zero Paid Fallback (`T07`)**: `scripts/local-model-runner.mjs` enforces `http://127.0.0.1` / `localhost` Ollama endpoints only, verifies `!remote_host && !remote_model` via `/api/show`, checks running context via `/api/ps`, and fails closed rather than calling external paid APIs.
- **Sequential Bounded Compute (`T06`)**: Tasks execute sequentially in disposable clones (`tmpdir()`) with strict timeouts, bounded retries (`maxAttempts: 3`), and deterministic cleanup.
