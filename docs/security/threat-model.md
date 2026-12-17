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
