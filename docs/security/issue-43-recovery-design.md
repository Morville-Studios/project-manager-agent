# Issue #43 targeted lease and `retry_exhausted` recovery design

Status: **Proposed design for architecture review (issue #43)**.
Related issues and PRs: `#41`, `#43`, PR `#45`, PR `#46`.
Related decisions: `GOV-008`, `SEC-003`, `SEC-002`.

**Do not modify persistent state or retry live communication until this design is reviewed, implemented, and approved.**

---

## 1. Observed state and context

`npm run setup:broker-state` (`--inspect-state`) confirmed the following protected state in `/var/lib/private/project-manager-agent-broker/comm-state.json`:
- `issue43GateStatus`: `retry_exhausted`
- `issue43RetriesRemaining`: `0`
- `hasActiveTokenLease`: `true` (`activeLeaseOperation: 'post_comment'`)
- `auditHistoryCount`: `1` (`rejected_403_attempt`)
- `hasRevocationEscalation`: `false`

The owner subsequently confirmed accepting the updated `morville-agent-developer` installation permissions (`Issues: Read & write` now granted on `project-manager-agent`), supporting the pending-acceptance hypothesis for the prior `HTTP 422` failure. Because `mintVerifiedToken` failed before returning a token, `finally` had no token to revoke and `activeTokenLease` remained set.

---

## 2. Design invariants

1. **Preserve all audit records**: Never delete `comm-state.json` or overwrite `auditHistory`. Append a full `lease_and_retry_exhausted_recovery` record capturing the prior `retry_exhausted` claim and `activeTokenLease` metadata.
2. **Verify token expiry or revocation**: Require at least **65 minutes** elapsed since `activeTokenLease.startedAt` (`now - startedAt >= 65 * 60 * 1000`, guaranteeing any hypothetical installation token has expired) before clearing `activeTokenLease`.
3. **Serialized owner-authenticated gate**: Run under the fixed `ai-box-broker-live-comment` unit (verifying `systemctl is-active` is false first) with `sudo` authentication and explicit typed confirmation (`RECOVER-LEASE-ISSUE-43`).
4. **Independent GitHub read-only check**: Temporarily allow **only** the recovery gate to mint a read-only `{ issues: 'read' }` token to check `#43` for an existing `morville-agent-developer[bot]` (`370236166`) comment matching `payloadHash`. If found, reconcile to `posted` and clear `activeTokenLease` without authorizing a retry.
5. **Separate approval for any new attempt**: Recovery **only** clears `activeTokenLease`, appends to `auditHistory`, and transitions `issue-43-live-comment-gate-v1` to `status: 'retry_authorized'` (`retriesRemaining: 1`). Executing the live comment requires a separate owner-operated `npm run setup:broker-comment` run (`DEPLOY`, `TPM2`, `sudo`, `COMMENT-VERIFY`).
6. **Single-use bound**: Allow at most one `lease_and_retry_exhausted_recovery` entry in `auditHistory` for `issue-43-live-comment-gate-v1`.

---

## 3. Proposed recovery flow

1. Pre-check (inside `withStateLock`):
   - Confirm `revocationEscalation` is not active.
   - Confirm `claims['issue-43-live-comment-gate-v1']` has `status === 'retry_exhausted'`, `retriesRemaining === 0`, and matching `payloadHash`.
   - Confirm `activeTokenLease` is for `operation === 'post_comment'` and `issueNumber === 43`, and `now - activeTokenLease.startedAt >= 65 * 60 * 1000`.
   - Confirm `auditHistory` does not already contain `type === 'lease_and_retry_exhausted_recovery'` for `issue-43-live-comment-gate-v1`.
2. Read-only GitHub check (`{ issues: 'read' }` + `DELETE /installation/token` revocation):
   - Check `#43` comments for `botUserId === 370236166` and exact `payloadHash`.
   - If found: transition claim to `posted`, clear `activeTokenLease`, append `auditHistory` entry, and return `reconciled_posted`.
3. If absent on GitHub and `ownerAttestedPermissionAccepted === true`:
   - Append `{ type: 'lease_and_retry_exhausted_recovery', issueNumber: 43, idempotencyKey, payloadHash, priorClaimStatus: 'retry_exhausted', priorLeaseStartedAt, recoveredAt: now }` to `auditHistory`.
   - Clear `activeTokenLease = null`.
   - Set `claims['issue-43-live-comment-gate-v1']` to `{ status: 'retry_authorized', retriesRemaining: 1, ... }`.
   - Return sanitized receipt (`recoveredStatus: 'retry_authorized'`, `auditHistoryCount`, `tokenRevoked: true`).

---

## 4. Required acceptance and negative tests (for implementation PR)

1. **Negative — Expiry not met**: Reject recovery if `< 65 minutes` elapsed since `activeTokenLease.startedAt`.
2. **Negative — Missing attestation / wrong issue**: Reject if `ownerAttestedPermissionAccepted !== true` or `pinnedIssues !== [43]`.
3. **Negative — Second recovery attempt**: Reject if `auditHistory` already contains `lease_and_retry_exhausted_recovery`.
4. **Positive — Comment already exists**: Reconcile to `posted`, clear `activeTokenLease`, revoke read-only token, and do not authorize retry.
5. **Positive — Absent on GitHub & `>=65m` elapsed**: Preserve `auditHistory` (count `1 -> 2`), clear `activeTokenLease`, authorize 1 bounded retry, and verify `inspectBrokerStateSummary` reports `hasActiveTokenLease: false, issue43GateStatus: 'retry_authorized', auditHistoryCount: 2`.
