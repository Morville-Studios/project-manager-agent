# Issue #43 targeted lease and `retry_exhausted` recovery design

Status: **Proposed design for owner approval (issue #43, revised per PR #47 review)**.
Related issues and PRs: `#41`, `#43`, PR `#45`, PR `#46`, PR `#47`.
Related decisions: `GOV-008`, `SEC-003`, `SEC-002`.

**Design only: do not implement, modify persistent state, or retry live communication until this design is approved by the owner.**

---

## 1. Observed state and context

`npm run setup:broker-state` (`--inspect-state`) confirmed the following protected state in `/var/lib/private/project-manager-agent-broker/comm-state.json`:
- `issue43GateStatus`: `retry_exhausted`
- `issue43RetriesRemaining`: `0`
- `hasActiveTokenLease`: `true` (`activeLeaseOperation: 'post_comment'`)
- `auditHistoryCount`: `1` (`rejected_403_attempt`)
- `hasRevocationEscalation`: `false`

The owner subsequently confirmed accepting the updated `morville-agent-developer` installation permissions (`Issues: Read & write`, `Pull requests: Read & write`, `Contents: Read & write`, `Actions: Read`, `Checks: Read`, `Metadata: Read` on `project-manager-agent`). That the original `HTTP 422` occurred at `POST /app/installations/194305360/access_tokens` before minting remains a **hypothesis**, not conclusively established from `comm-state.json` alone.

---

## 2. Design invariants

1. **Preserve all audit records (no generic reset)**: Never delete `comm-state.json` or erase `auditHistory`. Pin recovery exclusively to `issueNumber: 43`, `idempotencyKey: 'issue-43-live-comment-gate-v1'`, `operation: 'post_comment'`, and exact `payloadHash`, auditing **full prior metadata** (`priorClaim` including `status`, `retriesRemaining`, `retryConsumed`, `createdAt`, `updatedAt`, `payloadHash`, plus `priorActiveTokenLease`).
2. **Conservative expiry wait (`>= 65m` from last possible mint, trusted clock)**: Using a trusted host clock (`now`), require at least **65 minutes** elapsed since the **latest** conservative timestamp when a mint could have occurred: `max(activeTokenLease.startedAt, priorClaim.updatedAt, ownerConfirmedServiceExitAt)`, not `startedAt` alone.
3. **Serialized owner-authenticated gate**: Run under the fixed `ai-box-broker-live-comment` unit (verifying `systemctl is-active` is false first) with `sudo` authentication and explicit typed confirmation (`RECOVER-LEASE-ISSUE-43`).
4. **Atomic lease preservation & single-use recovery reservation before mint**:
   - Do **not** clear `activeTokenLease` before calling GitHub.
   - Inside `withStateLock` **before** minting any read-only recovery token, atomically preserve `priorActiveTokenLease`, record a **single-use recovery reservation** (which persists across crashes so a crashed recovery cannot be re-run), and reserve a new `recovery_read` lease.
5. **Read-only GitHub checks only (no write token during recovery)**:
   - Verify **accepted installation permissions** via App JWT `GET /repos/Morville-Studios/project-manager-agent/installation` (`repository_selection === 'selected'`, `suspended_at === null`, `permissions.issues === 'write'`).
   - Mint **only** a read-only `{ issues: 'read' }` token to check `#43` comments for `botUserId === 370236166`, `login === 'morville-agent-developer[bot]'`, `type === 'Bot'`, and exact `payloadHash`.
   - **Complete bounded pagination**: If comment pagination reaches the bound with `truncated === true`, treat absence as **inconclusive** and **stop** (fail closed; do not authorize retry).
6. **Commit `retry_authorized` only after verified revocation**:
   - Fail closed on crash, mint uncertainty, or `DELETE /installation/token` failure (persisting `revocationEscalation`).
   - Clear `activeTokenLease` / `recovery_read` lease and commit `retry_authorized` (`retriesRemaining: 1`) **only after** `DELETE /installation/token` succeeds, complete non-truncated absence is verified, and owner attestation + independent evidence review confirm no comment exists.
7. **Separate approval for any new attempt**: Recovery never posts a comment. Executing the single bounded retry requires a separate owner-operated `npm run setup:broker-comment` run (`DEPLOY`, `TPM2`, `sudo`, `COMMENT-VERIFY`).

---

## 3. Proposed recovery flow

1. **Pre-check & single-use reservation (`withStateLock`)**:
   - Confirm `revocationEscalation` is not active and no prior `lease_and_retry_exhausted_recovery` exists in `auditHistory` or `recoveryReservation`.
   - Confirm `claims['issue-43-live-comment-gate-v1']` has `status === 'retry_exhausted'`, `retriesRemaining === 0`, and matching `payloadHash`.
   - Confirm `activeTokenLease` has `operation === 'post_comment'` and `issueNumber === 43`, and `trustedNow - max(activeTokenLease.startedAt, claim.updatedAt, ownerConfirmedServiceExitAt) >= 65 * 60 * 1000`.
   - Atomically persist `recoveryReservation = { key, startedAt: trustedNow, priorLease: activeTokenLease }` and `recoveryReadLease` **before** calling GitHub.
2. **Read-only GitHub verification (App JWT + `{ issues: 'read' }`)**:
   - Verify installation metadata reports `permissions.issues === 'write'` (fail closed if still `read`).
   - Paginate `#43` comments to completion within bound; if `truncated === true`, revoke read token and **stop** (`inconclusive`).
   - Revoke read-only token (`DELETE /installation/token`); on revocation failure, persist `revocationEscalation` and **stop**.
3. **Post-revocation state commit (`withStateLock`)**:
   - Only after verified token revocation:
   - Append full prior claim + `priorActiveTokenLease` metadata to `auditHistory` (`type: 'lease_and_retry_exhausted_recovery'`).
   - Clear `activeTokenLease = null` and `recoveryReadLease = null`.
   - If exact bot comment was found: set claim `status: 'posted'`, `commentId`, and return `reconciled_posted`.
   - If complete non-truncated read confirmed absence and `ownerAttestedPermissionAccepted === true` and `ownerConfirmedServiceExitAt` is valid: set claim `status: 'retry_authorized'`, `retriesRemaining: 1`, and return `retry_authorized`.

---

## 4. Required acceptance and negative tests (for implementation PR)

1. **Negative — Expiry not met from last possible mint**: Reject if `< 65m` elapsed from `max(startedAt, claim.updatedAt, ownerConfirmedServiceExitAt)` or if `ownerConfirmedServiceExitAt` is invalid/missing.
2. **Negative — Missing attestation / wrong issue / unaccepted installation permissions**: Reject if `ownerAttestedPermissionAccepted !== true`, `pinnedIssues !== [43]`, or `GET /repos/.../installation` shows `permissions.issues !== 'write'`.
3. **Negative — Truncated pagination**: If `#43` comments exceed bounded pages (`truncated === true`), revoke read token and fail closed without authorizing retry.
4. **Negative — Crash / mint uncertainty / revoke failure during recovery**: Persist `recoveryReservation` / `revocationEscalation` and block a second recovery attempt across restarts (no silent lease clearance).
5. **Positive — Comment already exists**: Reconcile to `posted`, clear `activeTokenLease` only after verified revocation, and do not authorize retry.
6. **Positive — Complete non-truncated absence & `>=65m` elapsed**: Preserve full metadata in `auditHistory` (`1 -> 2`), revoke read token, clear `activeTokenLease`, set `retry_authorized` (`retriesRemaining: 1`), and verify `inspectBrokerStateSummary` reflects the update.
