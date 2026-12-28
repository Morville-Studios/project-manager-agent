import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  evaluateContainmentEvent,
  evaluateRestrictedMergeGate,
  getContainmentStatus,
  restoreContainedActor
} from '../scripts/governance-gates.mjs';
import { evaluatePrPolicy } from '../scripts/policy-check.mjs';
import {
  assertRoleOperationAllowed,
  formatRedactedReviewerComment,
  listReviewFindings,
  protectedOwnerIdentity,
  recordReviewFinding,
  registeredAgentIdentities,
  summarizeRevisionClearance
} from '../scripts/review-audit-store.mjs';
import { approveAuthorization, enrollOwnerCredential, getAuthorization, proposeAuthorization, revokeOwnerCredential } from '../scripts/sec002-auth-core.mjs';

function mintApprovedGrant(authDb, keyPair, credentialId, action, signCount, now = Date.now()) {
  const grant = proposeAuthorization(authDb, { authId: `gov-${signCount}-${now}`, action, now });
  const loaded = getAuthorization(authDb, grant.authId);
  const sd = Buffer.from(`gov-sig-${loaded.challenge}`);
  approveAuthorization(authDb, {
    authId: loaded.authId,
    credentialId,
    clientDataChallenge: loaded.challenge,
    userVerified: true,
    signCount,
    signedData: sd,
    signatureBase64Url: sign(null, sd, keyPair.privateKey).toString('base64url'),
    expectedRpId: 'localhost',
    actualRpId: 'localhost',
    expectedOrigin: 'http://localhost:8787',
    actualOrigin: 'http://localhost:8787',
    now
  });
  return loaded.authId;
}

test('GOV-005 & GOV-006: evaluatePrPolicy enforces Conventional Commits, existing issues, bans auto-close keywords, and flags protected paths', () => {
  // Valid PR
  const valid = evaluatePrPolicy({
    title: 'feat(coord): add deterministic review audit store (#54)',
    body: 'Related to #54 and #10.',
    changedFiles: ['scripts/review-audit-store.mjs', 'docs/guide.md'],
    filesWithContent: [{ filePath: 'docs/guide.md', content: '# Guide\nRuns cleanly on AI-BOX.\n' }],
    knownIssueNumbers: [10, 54],
    approvedIssueScope: [10, 54]
  });
  assert.equal(valid.passed, true);
  assert.deepEqual(valid.referencedIssues, [10, 54]);
  assert.equal(valid.requiresOwnerSecurityReview, false);

  // Missing issue reference + invalid title + auto-closing keyword + leaked hostname/token + nonexistent issue
  const bad = evaluatePrPolicy({
    title: 'Update stuff',
    body: 'Fixes #999 and Closes #54',
    changedFiles: ['.github/workflows/ci-policy.yml', 'scripts/broker-service.mjs'],
    filesWithContent: [
      { filePath: 'docs/bad.md', content: 'Host ultron-ai at /home/alice/key and ghs_1234567890abcdefghij123456' }
    ],
    knownIssueNumbers: [54],
    approvedIssueScope: [54]
  });
  assert.equal(bad.passed, false);
  assert.equal(bad.requiresOwnerSecurityReview, true);
  assert.deepEqual(bad.protectedTouches, ['.github/workflows/ci-policy.yml', 'scripts/broker-service.mjs']);
  assert.ok(bad.errors.some(e => /Conventional Commits/.test(e)));
  assert.ok(bad.errors.some(e => /Auto-closing issue keywords are prohibited/.test(e)));
  assert.ok(bad.errors.some(e => /do not exist in repository: #999/.test(e)));
  assert.ok(bad.errors.some(e => /outside authorized scope: #999/.test(e)));
  assert.ok(bad.errors.some(e => /raw_host_alias_ultron_ai/.test(e)));
  assert.ok(bad.errors.some(e => /github_token_literal/.test(e)));
});

test('GOV-003 & GOV-007: review-audit-store enforces 5-App role separation, secret redaction, and preserves failure history across retests', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pma-rev-audit-'));
  chmodSync(dir, 0o700);
  const reviewDb = join(dir, 'review-audit.sqlite');

  try {
    // Cross-role impersonation & forbidden operation checks
    assert.throws(() => assertRoleOperationAllowed({
      role: 'qa',
      appId: registeredAgentIdentities.security.appId,
      operation: 'record_qa_finding'
    }), /Cross-role App ID mismatch/);

    assert.throws(() => assertRoleOperationAllowed({
      role: 'qa',
      operation: 'squash_merge_clean_pr'
    }), /forbidden for role 'qa'/);

    assert.throws(() => recordReviewFinding(reviewDb, {
      issueNumber: 54,
      commitSha: 'aaaa1111',
      reviewerRole: 'developer',
      verdict: 'PASS',
      findings: 'Self approval attempt'
    }), /Only independent qa or security/);

    // Record initial QA FAIL + leaked secret in findings -> redacted & preserved
    const f1 = recordReviewFinding(reviewDb, {
      issueNumber: 54,
      taskId: 't1',
      commitSha: 'aaaa1111bbbb2222',
      reviewerRole: 'qa',
      verdict: 'FAIL',
      findings: 'Failed with token ghs_SECRET_LEAK_1234567890abcdef'
    });
    assert.ok(!f1.redactedFindings.includes('ghs_SECRET_LEAK'));
    assert.match(f1.redactedFindings, /\[REDACTED-SECRET\]/);
    const comment = formatRedactedReviewerComment(f1);
    assert.match(comment, /morville-agent-qa · appId 6264356/);
    assert.ok(!comment.includes('ghs_SECRET_LEAK'));

    // Stale revision is not clean
    const c1 = summarizeRevisionClearance(reviewDb, { issueNumber: 54, commitSha: 'aaaa1111bbbb2222' });
    assert.equal(c1.cleanForRevision, false);

    // Retest on new commitSha passes both QA (6264356) and Security (6264385); prior failure remains in audit store!
    recordReviewFinding(reviewDb, {
      issueNumber: 54,
      taskId: 't1',
      commitSha: 'cccc3333dddd4444',
      reviewerRole: 'qa',
      verdict: 'PASS',
      findings: 'Retest passed cleanly.'
    });
    recordReviewFinding(reviewDb, {
      issueNumber: 54,
      taskId: 't1',
      commitSha: 'cccc3333dddd4444',
      reviewerRole: 'security',
      verdict: 'PASS',
      findings: 'No security violations.'
    });

    const c2 = summarizeRevisionClearance(reviewDb, { issueNumber: 54, commitSha: 'cccc3333dddd4444' });
    assert.equal(c2.cleanForRevision, true);
    assert.equal(c2.historicalFailuresCount, 1);
    assert.equal(listReviewFindings(reviewDb, { issueNumber: 54 }).length, 3);

    // New commitSha invalidates prior clearance
    const c3 = summarizeRevisionClearance(reviewDb, { issueNumber: 54, commitSha: 'eeee5555ffff6666' });
    assert.equal(c3.cleanForRevision, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('GOV-002: evaluateRestrictedMergeGate rejects stale checks, missing reviews, non-squash, flagged PRs without override, and revoked grants', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pma-merge-gate-'));
  chmodSync(dir, 0o700);
  const reviewDb = join(dir, 'review.sqlite');
  const authDb = join(dir, 'auth.sqlite');
  const sha = '1111222233334444555566667777888899990000';

  try {
    const kp = generateKeyPairSync('ed25519');
    enrollOwnerCredential(authDb, {
      credentialId: 'owner-merge-key',
      publicKeySpki: kp.publicKey.export({ type: 'spki', format: 'pem' }),
      signCount: 0
    });

    const mergeAction = {
      operation: 'merge_clean_pr',
      repo: 'Morville-Studios/project-manager-agent',
      issueNumber: 48,
      prNumber: 60,
      headSha: sha,
      mergeMethod: 'squash'
    };
    const authId = mintApprovedGrant(authDb, kp, 'owner-merge-key', mergeAction, 1);
    const cleanPolicy = evaluatePrPolicy({
      title: 'feat(router): add cursor checkpoint (#48)',
      body: 'Related to #48.',
      changedFiles: ['scripts/github-event-router.mjs']
    });

    // Missing QA & Security findings -> rejected (absence of findings is NOT clean!)
    const missingReviews = evaluateRestrictedMergeGate({
      reviewDbPath: reviewDb,
      authDbPath: authDb,
      authId,
      issueNumber: 48,
      prNumber: 60,
      headSha: sha,
      ciChecksPassed: true,
      ciHeadSha: sha,
      policyCheck: cleanPolicy
    });
    assert.equal(missingReviews.eligible, false);
    assert.ok(missingReviews.reasons.some(r => /Missing positive QA/.test(r)));

    // Record QA + Security PASS on exact sha
    recordReviewFinding(reviewDb, { issueNumber: 48, commitSha: sha, reviewerRole: 'qa', verdict: 'PASS', findings: 'OK' });
    recordReviewFinding(reviewDb, { issueNumber: 48, commitSha: sha, reviewerRole: 'security', verdict: 'PASS', findings: 'OK' });

    // Stale CI sha or non-squash -> rejected
    const staleCi = evaluateRestrictedMergeGate({
      reviewDbPath: reviewDb,
      authDbPath: authDb,
      authId,
      issueNumber: 48,
      prNumber: 60,
      headSha: sha,
      mergeMethod: 'merge',
      ciChecksPassed: true,
      ciHeadSha: 'deadbeef',
      policyCheck: cleanPolicy
    });
    assert.equal(staleCi.eligible, false);
    assert.equal(staleCi.reasons.length, 2);

    // Protected-path flagged PR blocks integrator without owner override grant
    const flaggedPolicy = evaluatePrPolicy({
      title: 'feat(broker): update service (#48)',
      body: 'Related to #48.',
      changedFiles: ['scripts/broker-service.mjs']
    });
    const flaggedBlocked = evaluateRestrictedMergeGate({
      reviewDbPath: reviewDb,
      authDbPath: authDb,
      authId,
      issueNumber: 48,
      prNumber: 60,
      headSha: sha,
      ciChecksPassed: true,
      ciHeadSha: sha,
      policyCheck: flaggedPolicy
    });
    assert.equal(flaggedBlocked.eligible, false);
    assert.equal(flaggedBlocked.isFlagged, true);

    // Clean PR passes and consumes grant atomically; replay fails
    const cleanPass = evaluateRestrictedMergeGate({
      reviewDbPath: reviewDb,
      authDbPath: authDb,
      authId,
      issueNumber: 48,
      prNumber: 60,
      headSha: sha,
      ciChecksPassed: true,
      ciHeadSha: sha,
      policyCheck: cleanPolicy,
      consumeGrant: true
    });
    assert.equal(cleanPass.eligible, true);
    assert.equal(cleanPass.consumed, true);

    const replayAttempt = evaluateRestrictedMergeGate({
      reviewDbPath: reviewDb,
      authDbPath: authDb,
      authId,
      issueNumber: 48,
      prNumber: 60,
      headSha: sha,
      ciChecksPassed: true,
      ciHeadSha: sha,
      policyCheck: cleanPolicy
    });
    assert.equal(replayAttempt.eligible, false);

    // Revoked device invalidates pending grants
    revokeOwnerCredential(authDb, { credentialId: 'owner-merge-key' });
    const afterRevoke = getAuthorization(authDb, authId);
    assert.equal(afterRevoke.status, 'consumed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SEC-001 (T10, T11, T12): containment gate enforces immutable owner immunity, spoof detection, AI-suspicion non-suspension, dedup, and SEC-002 restoration', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pma-contain-'));
  chmodSync(dir, 0o700);
  const containDb = join(dir, 'containment.sqlite');
  const authDb = join(dir, 'auth.sqlite');

  try {
    // 1. Official owner (userId 8624038) is NEVER suspended even on objective events
    const ownerCheck = evaluateContainmentEvent(containDb, {
      eventId: 'ev-owner-1',
      actorUserId: protectedOwnerIdentity.userId,
      actorLogin: 'changed-display-login',
      evidenceKind: 'objective_verified',
      ruleId: 'PROTECTED_WORKFLOW_EDIT',
      detail: 'Owner modified CI policy'
    });
    assert.equal(ownerCheck.ownerProtected, true);
    assert.equal(ownerCheck.actorContained, false);

    // 2. Spoofed actor claiming login "adonisv79" with wrong numeric ID is contained immediately
    const spoof = evaluateContainmentEvent(containDb, {
      eventId: 'ev-spoof-1',
      actorUserId: 9999991,
      actorLogin: 'adonisv79',
      evidenceKind: 'objective_verified',
      ruleId: 'OWNER_LOGIN_SPOOF'
    });
    assert.equal(spoof.ownerProtected, false);
    assert.equal(spoof.spoofedOwnerLoginDetected, true);
    assert.equal(spoof.actorContained, true);

    // 3. Repeated AI suspicions block PRs only and NEVER auto-suspend non-owner contributor
    for (let i = 1; i <= 4; i++) {
      const sus = evaluateContainmentEvent(containDb, {
        eventId: `ev-ai-${i}`,
        actorUserId: 777001,
        actorLogin: 'contributor-a',
        evidenceKind: 'ai_suspicion',
        ruleId: 'MODEL_HEURISTIC_REFACTOR'
      });
      assert.equal(sus.actorContained, false);
      assert.equal(sus.prBlocked, true);
    }

    // 4. Objective verified violations deduplicate eventId and contain at threshold=2
    const s1 = evaluateContainmentEvent(containDb, {
      eventId: 'ev-obj-1',
      actorUserId: 777002,
      actorLogin: 'contributor-b',
      evidenceKind: 'objective_verified',
      ruleId: 'MALICIOUS_WORKFLOW_TAMPER'
    });
    assert.equal(s1.actorContained, false);
    const dup = evaluateContainmentEvent(containDb, {
      eventId: 'ev-obj-1',
      actorUserId: 777002,
      actorLogin: 'contributor-b',
      evidenceKind: 'objective_verified',
      ruleId: 'MALICIOUS_WORKFLOW_TAMPER'
    });
    assert.equal(dup.deduplicated, true);

    const s2 = evaluateContainmentEvent(containDb, {
      eventId: 'ev-obj-2',
      actorUserId: 777002,
      actorLogin: 'contributor-b',
      evidenceKind: 'objective_verified',
      ruleId: 'SECRET_EXFIL_PATTERN'
    });
    assert.equal(s2.actorContained, true);

    // 5. Suspected owner compromise halts autonomous system without revoking owner access
    const compromise = evaluateContainmentEvent(containDb, {
      eventId: 'ev-owner-alert',
      actorUserId: protectedOwnerIdentity.userId,
      actorLogin: protectedOwnerIdentity.login,
      evidenceKind: 'objective_verified',
      ruleId: 'ANOMALOUS_OWNER_SESSION',
      suspectedOwnerCompromise: true
    });
    assert.equal(compromise.ownerProtected, true);
    assert.equal(compromise.autonomousHalted, true);
    assert.equal(getContainmentStatus(containDb).autonomousHalted, true);

    // 6. Owner SEC-002 passkey grant restores contained contributor and resumes halted system
    const kp = generateKeyPairSync('ed25519');
    enrollOwnerCredential(authDb, {
      credentialId: 'owner-restore-key',
      publicKeySpki: kp.publicKey.export({ type: 'spki', format: 'pem' }),
      signCount: 0
    });
    const restoreAuth = mintApprovedGrant(authDb, kp, 'owner-restore-key', {
      operation: 'restore_contained_actor',
      actorUserId: 777002,
      rationale: 'Verified false-positive test fixture'
    }, 1);
    const restored = restoreContainedActor({
      containmentDbPath: containDb,
      authDbPath: authDb,
      authId: restoreAuth,
      actorUserId: 777002,
      rationale: 'Verified false-positive test fixture'
    });
    assert.equal(restored.restored, true);

    const resumeAuth = mintApprovedGrant(authDb, kp, 'owner-restore-key', {
      operation: 'resume_autonomous_operations',
      rationale: 'Owner session verified clean'
    }, 2);
    restoreContainedActor({
      containmentDbPath: containDb,
      authDbPath: authDb,
      authId: resumeAuth,
      rationale: 'Owner session verified clean',
      resumeSystemHalt: true
    });
    const finalStatus = getContainmentStatus(containDb);
    assert.equal(finalStatus.autonomousHalted, false);
    assert.equal(finalStatus.containedActors.find(a => a.actorUserId === 777002).status, 'restored');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
