# Threat model and security design rationale

Status: proposed baseline for owner review (issue #4). This is a requirements and rationale record, not a claim of implemented controls. Preserve threat IDs when revising architecture; link design decisions, implementation issues and verification evidence to them.

## Security objective

Protect repository integrity, owner authority, local infrastructure, credentials, availability and spending. AI output is a proposal, never authority. Enforce permissions and authorization outside the model. No system can guarantee total security; fail closed and document residual risks.

## Trust boundaries

Public issues, PRs, code, comments, web pages, model outputs and project status are untrusted. ChatGPT planning is separate from authenticated approval. GitHub is the planning source of truth, not proof that a request is authorized. Temporal coordinates approved work; local model inference does not itself confer tool access. Tool brokers, execution isolation and GitHub permissions enforce boundaries. Owner/admin compromise and trusted infrastructure compromise remain material risks.

## Threat register

| ID | Threat and why it matters | Proposed controls | Verification / residual risk |
| --- | --- | --- | --- |
| T01 | Unauthorized person uses an unlocked or stolen chat session to issue instructions; text cannot establish identity. | Separate phishing-resistant owner authentication and action-specific approval for sensitive operations; evaluate registered device binding. | Chat-only requests cannot launch work or merge. Stolen authenticated devices and recovery paths remain risks. |
| T02 | Indirect prompt injection in code, comments, issues or web content manipulates agents into treating data as instructions. | Separate data from authority, restrict tool calls through deterministic policy, no secrets in reviewer context, flag suspicious content. | Adversarial fixtures cannot trigger unauthorized actions even if detection fails. Detection alone is not a security boundary. |
| T03 | Malicious contributor disguises malware or a backdoor as a legitimate fix. | Isolated review and testing, static/dependency/secret scanning, independent review and required checks bound to the reviewed revision. | Seed harmless test fixtures and verify rejection. Scanners and models can miss novel attacks. |
| T04 | Compromised agent or tool runtime accesses credentials, host files or repository administration. | Least-privilege separate identities, short-lived scoped tokens, brokered tools, disposable execution, restricted network and filesystem, no agent bypass. | Denied access tests for secrets, host and admin operations. Host/runtime compromise remains a risk. |
| T05 | Approved milestone scope is changed after approval or replayed. | Immutable versioned scope, approval bound to exact content and action, expiry/revocation and replay protection. | Modified, expired, revoked or replayed approvals fail. Exact signing and storage mechanism pending. |
| T06 | Infinite loops, retries or excessive concurrency exhaust compute or disrupt local services. | Bounded timeouts, retries, queue limits, cancellation, single inference by default and measured concurrency. | Stress and cancellation tests; verify resource limits outside model control. |
| T07 | Agent enables paid services or falls back to cloud inference, causing unexpected bills. | Local-only default, deny unapproved external service access, explicit cost authorization and enforceable caps where available. | Attempted paid fallback fails; electricity and hardware costs remain. |
| T08 | Unauthorized merge, direct push or stale review introduces unvalidated code. | Protected main, required PRs, independent checks and approval tied to current revision, restricted merge identity and no bypass. | Reject direct pushes and stale/missing checks; test in safe environment. Bootstrap currently lacks mandatory independent approvals/checks. |
| T09 | Duplicate claims or retries cause competing implementations, wasted compute or repeated side effects. | Atomic task claims, durable idempotency keys, lease/fencing strategy and reconciliation. | Concurrent claim and retry tests prove one effective owner and no duplicate side effects. |

## Cross-cutting requirements

- Treat project status, labels, priority and milestone membership as planning metadata, never execution or merge authorization.
- Reconciliation is deterministic and narrowly permitted; ambiguous cases are escalated.
- Never run untrusted public PR code directly on a persistent local host or with privileged credentials.
- Record security-relevant decisions, approvals, policy denials and outcomes without leaking secrets.
- Separate independent review authority from implementation; sharing a model does not establish independent identity or guarantee independent judgment.
- Reassess controls when moving from public to private repositories, changing providers or enabling new capabilities.
- No autonomous execution or merging until applicable controls are implemented, tested and accepted by the owner.

## Open decisions

Owner authentication design (including device registration, passkeys, recovery, revocation and per-action approval), exact approval format, identity/permission matrix, isolation and credential broker, merge policy, resource budgets and milestone concurrency remain to be agreed. Device binding is a proposal, not an approved requirement or a guarantee that a specific human is present.

## Architecture traceability

Every security-sensitive architecture decision should identify the threat IDs it addresses, explain why the chosen control is appropriate, identify alternatives and residual risk, and specify acceptance tests. Changes to controls require reviewed documentation PRs. Keep this register current as new threats emerge; do not silently remove threats when implementation changes.


## Incident containment and protected owner authority

Owner requirements: security-risk PRs must not be automatically merged; flag, log and notify the owner. Only the independently authenticated repository owner may authorize an exception and perform a flagged merge. Keep the finding and exception rationale in the audit record. The exact owner-only exception mechanism must be designed and tested; ordinary GitHub admin access or a chat instruction is not sufficient proof of independent approval.

| ID | Threat and rationale | Required control and verification |
| --- | --- | --- |
| T10 | Repeated malicious contributor behavior, including attempts to erase evidence, delete others' code maliciously or disable security controls, can undermine repository integrity. | Flag and preserve evidence, block affected changes, escalate repeated suspicious behavior for containment. Provide a narrowly scoped deterministic suspension mechanism, not arbitrary agent-controlled user administration. Test false positives, identity validation, repeated-event deduplication and restoration by owner. |
| T11 | A compromised security agent or containment mechanism could lock out legitimate contributors or the repository owner. | Agents must not add, edit or delete users, change roles, grant access or directly administer collaborator permissions. Protect the official repository owner (GitHub login adonisv79; verify immutable account ID against trusted configuration). Never suspend or revoke that identity through automation. Test owner immunity, including spoofed names and changed email addresses. |
| T12 | Attackers erase or alter security findings or manipulate a flagged PR after review. | Maintain durable audit evidence outside contributor-writable branches; bind findings and decisions to exact PR revision. New commits invalidate previous clearance. Test audit tampering and stale approvals. |

### Enforcement boundaries

- Review agents can submit structured findings; a trusted policy service determines blocking status and records evidence. Findings cannot grant permissions or execute arbitrary administration.
- Security-related checks fail closed on findings, missing results or errors. The exact severity taxonomy and override mechanism remain open.
- Contributor suspension is a desired containment capability, but the policy threshold, approval requirement, GitHub permission model and recovery process must be agreed before enabling it. Public users may still fork or propose PRs after collaborator access is removed; containment must also gate processing and merging. Legitimate deletions or refactoring alone do not establish malicious intent.
- No agent may directly add, edit or delete users or grant/revoke repository access. If automated suspension is approved, implement a dedicated deterministic security function with narrowly constrained inputs, protected owner exclusion and independently audited actions. No generic user-management tool is exposed to agents.
- If the protected owner is suspected compromised, halt autonomous execution and merging, preserve evidence and alert through an independently configured channel. Do not revoke owner access. Account recovery and protection against owner-level compromise require separate planning; repository automation cannot guarantee protection against an administrator who can alter its controls.
- Use the verified immutable GitHub account ID for owner protection, not an email address or a display name. Do not publish private authentication identifiers or credentials unnecessarily.
- No automated suspension or flagged-PR override is authorized until policy and enforcement are approved and tested.


## Decision SEC-001 — Evidence-based contributor containment

Status: owner-approved policy; implementation and activation pending. Related threats: T03, T04, T08, T10, T11, T12.

The owner approved a hybrid containment policy: automatically suspend non-owner contributor access when predefined, objectively verified security violation thresholds are met; notify the owner and preserve evidence. For ambiguous behavior or AI-generated suspicions without independently verified evidence, immediately block affected PRs and request authenticated owner approval before suspension.

Rationale: rapid containment limits ongoing harm while avoiding account lockouts based solely on model judgments or legitimate code changes. Repeated model suspicions alone do not become objective evidence.

Enforce through a dedicated deterministic security function, never general-purpose agent user administration. The verified immutable owner identity is always exempt from suspension. If owner compromise is suspected, halt autonomous operations and alert without revoking owner access. Only the independently authenticated owner may authorize flagged PR exceptions or restore suspended access. Preserve all findings and decisions.

Before activation, agree exact objective evidence criteria, thresholds, deduplication, scope, permission model, notification and recovery mechanisms. Fail closed on uncertain identity or evidence. Test owner exemption, false positives, repeated events, unauthorized requests, audit integrity and restoration. No suspension capability is authorized for live use until implementation is reviewed and tested.

All material architecture and security decisions must be recorded in version-controlled documentation via PR, with decision status, rationale, threat references, alternatives or tradeoffs, and verification criteria. Distinguish owner-approved policy from proposed design and implemented controls.


## Decision SEC-002 — Independent passkey authorization

Status: owner-approved policy; detailed architecture proposal in [SEC-002.md](../architecture/decisions/SEC-002.md) (issue #37, implementation pending). Related threats: T01, T05, T08, T11.

Sensitive operations require independent owner approval through a separate authorization page using passkeys with user verification. Bind each approval to the exact operation and immutable scope/revision; reject replay, expiry and unauthorized identity. Chat instructions and project status are not authorization. Prefer phishing-resistant authentication over passwords or chat confirmation. Passkeys alone do not prove a particular physical device (synced credentials are possible); registered-device binding, enrollment, recovery and revocation design remain open. Test unauthorized, modified, replayed and expired requests and recovery before activation.

## Proposed repository governance standard

Prefer native GitHub controls where available on the current free public repository. Evaluate PR and issue templates, Conventional Commits, CODEOWNERS for sensitive paths (including CODEOWNERS itself), required checks and protected branches. Templates are guidance, not enforcement; deterministic checks must validate required metadata and security gates. GitHub teams require organization ownership; do not transfer the repository or grant permissions without owner approval. Logical agent roles are not GitHub teams or independent reviewers. Avoid owner self-review deadlocks and broad bypass privileges; design owner-only flagged-PR exceptions separately. Verify feature availability and enforcement before enabling rules. Keep policy validation outside untrusted PR control. Reference: https://docs.github.com/en/pull-requests/reference/managing-and-standardizing-pull-requests


## Decision GOV-001 — Organization-based repository governance

Status: owner-approved and repository transfer completed. Repository: https://github.com/Morville-Studios/project-manager-agent. Immutable repository ID 1499961954 retained. Rationale: enable team-based responsibility and centralized governance while maintaining a free-first public proof of concept. No paid plan or service activation without explicit owner authorization.

Post-transfer checks confirmed open issues #1 and #4, PR #5, active main ruleset and organization connector installation in selected-repositories mode. A write to this documentation branch tests restored access. Exact selected repository list, organization owner membership, billing plan and project board configuration still require verification. Existing ruleset requires PRs and squash merges but zero approving reviews and no required status checks; final security enforcement remains pending.

Organization owners are part of the administrative trust boundary. Protect the designated owner identity from automated suspension and do not allow agents to administer organization membership or teams. Team design, permission assignments and organization-level controls require separate review. Do not assume organization migration itself enforces separation of duties.


## Decision GOV-002 — Automatic merging of clean authorized PRs

Status: owner-approved policy; implementation pending. Related threats: T03, T05, T08, T12. Avoid owner bottlenecks while preserving independent security gates. A restricted merge identity may merge only PRs within an active authenticated authorization scope, with all required functional and security checks passing for the exact current revision, independent review requirements satisfied, no unresolved blocking findings, and branch protection satisfied. Revalidate scope, revocation, revision and checks at merge time; fail closed on missing, stale or ambiguous evidence. Use protected-branch squash merges; no direct pushes or broad bypass. Flagged PRs remain owner-only exceptions with independently authenticated approval and durable audit evidence. A clean PR is not merely one with no reported findings: required checks must positively complete. Test stale checks, changed revisions, revoked authorization, unauthorized scope and flagged PR rejection. Exact GitHub enforcement and race handling remain open.

## Decision GOV-003 — Reviewer reporting and traceability

Status: owner-approved requirement; implementation pending. QA and security reviewers must be able to comment on issues and PRs, report failures, link evidence, explain rejection and record retest outcomes. Grant narrowly scoped reporting permissions through dedicated identities or brokered functions, not general repository write/admin privileges. Reviewers must not edit implementation code, delete or alter others' findings, grant access, or merge. GitHub comments are collaboration records, not immutable audit evidence; preserve authoritative findings in a separate protected audit store. Public comments must redact secrets and exploitable sensitive details, with restricted evidence references where appropriate. Bind findings to issue/PR and revision, record reviewer identity, check result and disposition; resolve findings through verified retest without erasing history. Comments alone cannot clear security gates. Test reporting access, forbidden operations and evidence preservation.

## Proposed role model (pending detailed permission design)

Human teams: Architects (triage), Developers (write), QA and Security Reviewers (read plus permitted reporting), Maintainers (maintain); protected owner separately. Automation identities: planning/state reconciliation, implementation, validation, merge and deterministic containment. GitHub native roles are coarse and do not by themselves enforce this matrix; evaluate scoped GitHub Apps and brokered operations. Do not create teams or grant access until permission mapping is reviewed. Shared model inference does not confer independent review identity.


## Decision GOV-004 — Logical role separation

Status: owner-approved logical permission model; native GitHub mapping and activation pending. Related threats: T03, T04, T08, T10, T11, T12. Architects manage requirements; developers implement and submit PRs; QA validates functionality; security reviewers validate security. All four may read and comment on issues and PRs and report findings. None may merge directly, override security findings, manage users or delete audit evidence. Maintainers coordinate repository operations without security override authority. A separate restricted automation identity merges clean authorized PRs under GOV-002; flagged exceptions remain owner-only. Preserve separate automation identities for orchestration, implementation, validation, merge and containment. Rationale: least privilege, independent accountability and avoidance of self-approval. Native team roles alone may be too broad; use scoped identities and deterministic brokers where necessary. Verify effective permissions with positive and negative tests before activation. No teams or permissions are changed by this approval.
