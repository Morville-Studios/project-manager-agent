// Deterministic restricted Clean-PR Merge Gate (GOV-002) and Evidence-Based Containment Gate (SEC-001).
// Enforces revision-bound QA + Security receipts, squash-only restricted merging, owner-only flagged-PR
// exceptions, immutable owner immunity (adonisv79 / 8624038), and emergency autonomous halt on owner-risk alerts.
import { chmodSync, lstatSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { assertRoleOperationAllowed, protectedOwnerIdentity, registeredAgentIdentities, summarizeRevisionClearance } from './review-audit-store.mjs';
import { consumeAuthorization, getAuthorization } from './sec002-auth-core.mjs';

export class GovernanceGateError extends Error {}
function deny(reason) { throw new GovernanceGateError(reason); }

function openContainmentDb(dbPath) {
  if (typeof dbPath !== 'string' || !dbPath.length) deny('Protected containment dbPath is required.');
  const dir = dirname(dbPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const info = lstatSync(dir);
  if (!info.isDirectory() || (info.mode & 0o022) !== 0) {
    deny('Containment directory must be non-symlink and private (0700).');
  }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS containment_events (
      event_id TEXT PRIMARY KEY,
      actor_user_id INTEGER NOT NULL,
      actor_login TEXT NOT NULL,
      evidence_kind TEXT NOT NULL,
      rule_id TEXT NOT NULL,
      pr_number INTEGER,
      detail TEXT NOT NULL,
      disposition TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS contained_actors (
      actor_user_id INTEGER PRIMARY KEY,
      actor_login TEXT NOT NULL,
      status TEXT NOT NULL,
      objective_count INTEGER NOT NULL DEFAULT 0,
      reason TEXT NOT NULL,
      contained_at INTEGER,
      restored_at INTEGER,
      restored_by_auth_id TEXT,
      restoration_note TEXT
    );
    CREATE TABLE IF NOT EXISTS system_state (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
  try { chmodSync(dbPath, 0o600); } catch { /* ignore */ }
  return db;
}

export function getContainmentStatus(containmentDbPath) {
  const db = openContainmentDb(containmentDbPath);
  try {
    const haltRow = db.prepare(`SELECT value_json, updated_at FROM system_state WHERE key = 'autonomous_halt'`).get();
    const halt = haltRow ? JSON.parse(haltRow.value_json) : { halted: false, reason: null };
    const actors = db.prepare(`SELECT actor_user_id AS actorUserId, actor_login AS actorLogin, status, objective_count AS objectiveCount, reason, contained_at AS containedAt, restored_at AS restoredAt, restored_by_auth_id AS restoredByAuthId FROM contained_actors ORDER BY actor_user_id ASC`).all();
    const events = db.prepare(`SELECT event_id AS eventId, actor_user_id AS actorUserId, actor_login AS actorLogin, evidence_kind AS evidenceKind, rule_id AS ruleId, pr_number AS prNumber, detail, disposition, created_at AS createdAt FROM containment_events ORDER BY created_at DESC LIMIT 50`).all();
    return {
      autonomousHalted: Boolean(halt.halted),
      haltReason: halt.reason ?? null,
      protectedOwner: protectedOwnerIdentity,
      liveGitHubSuspensionEnabled: false,
      containedActors: actors,
      recentEvents: events
    };
  } finally {
    db.close();
  }
}

export function isAutonomousExecutionHalted(containmentDbPath) {
  return getContainmentStatus(containmentDbPath).autonomousHalted;
}

export function haltAutonomousOperations(containmentDbPath, { reason, now = Date.now() }) {
  const db = openContainmentDb(containmentDbPath);
  try {
    db.prepare(`
      INSERT INTO system_state (key, value_json, updated_at)
      VALUES ('autonomous_halt', ?, ?)
      ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
    `).run(JSON.stringify({ halted: true, reason: String(reason ?? 'Emergency security halt').slice(0, 400) }), now);
    return { autonomousHalted: true, reason: String(reason ?? 'Emergency security halt').slice(0, 400) };
  } finally {
    db.close();
  }
}

/**
 * Evaluates a security event under SEC-001 (T10, T11, T12):
 * - Immutable owner ID 8624038 is ALWAYS exempt from suspension; suspected owner compromise halts autonomous ops instead.
 * - Spoofed login 'adonisv79' with different numeric userId is caught as identity spoofing.
 * - AI suspicions ('ai_suspicion') ONLY flag/block the PR; repeated AI suspicions never auto-suspend an actor.
 * - Objective verified violations ('objective_verified') deduplicate by eventId and quarantine at threshold (default 2).
 */
export function evaluateContainmentEvent(containmentDbPath, {
  eventId,
  actorUserId,
  actorLogin,
  evidenceKind,
  ruleId,
  prNumber = null,
  detail = '',
  objectiveThreshold = 2,
  suspectedOwnerCompromise = false,
  callerRole = 'security',
  callerAppId = registeredAgentIdentities.security.appId,
  now = Date.now()
}) {
  assertRoleOperationAllowed({ role: callerRole, appId: callerAppId, operation: 'evaluate_containment' });
  if (typeof eventId !== 'string' || eventId.trim().length < 3) deny('Valid unique eventId is required.');
  if (!Number.isSafeInteger(actorUserId) || actorUserId <= 0) deny('Immutable numeric actorUserId is required.');
  if (typeof actorLogin !== 'string' || !actorLogin.trim()) deny('actorLogin is required.');
  if (evidenceKind !== 'objective_verified' && evidenceKind !== 'ai_suspicion') {
    deny("evidenceKind must be 'objective_verified' or 'ai_suspicion'.");
  }

  const db = openContainmentDb(containmentDbPath);
  try {
    db.exec('BEGIN IMMEDIATE');
    const dup = db.prepare(`SELECT event_id, disposition FROM containment_events WHERE event_id = ?`).get(eventId);
    if (dup) {
      db.exec('COMMIT');
      return { deduplicated: true, eventId, disposition: dup.disposition, ownerProtected: actorUserId === protectedOwnerIdentity.userId };
    }

    // Protected Owner Immunity (T11, SEC-001): verified strictly by immutable numeric GitHub user ID (8624038)
    if (actorUserId === protectedOwnerIdentity.userId) {
      const disposition = suspectedOwnerCompromise ? 'owner_exempt_autonomous_halted' : 'owner_exempt_logged_only';
      if (suspectedOwnerCompromise) {
        db.prepare(`
          INSERT INTO system_state (key, value_json, updated_at)
          VALUES ('autonomous_halt', ?, ?)
          ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
        `).run(JSON.stringify({ halted: true, reason: `Suspected owner compromise alert (${ruleId}); owner access preserved.` }), now);
      }
      db.prepare(`
        INSERT INTO containment_events (event_id, actor_user_id, actor_login, evidence_kind, rule_id, pr_number, detail, disposition, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(eventId, actorUserId, actorLogin, evidenceKind, String(ruleId), prNumber, String(detail).slice(0, 500), disposition, now);
      db.exec('COMMIT');
      return {
        deduplicated: false,
        ownerProtected: true,
        actorContained: false,
        autonomousHalted: Boolean(suspectedOwnerCompromise),
        disposition
      };
    }

    const spoofedOwnerName = actorLogin.toLowerCase() === protectedOwnerIdentity.login.toLowerCase();
    const existingActor = db.prepare(`SELECT objective_count, status FROM contained_actors WHERE actor_user_id = ?`).get(actorUserId);
    let nextObjectiveCount = existingActor?.objective_count ?? 0;
    let actorStatus = existingActor?.status ?? 'active';
    let disposition = 'pr_flagged_owner_review_required';

    if (evidenceKind === 'objective_verified') {
      nextObjectiveCount += 1;
      if (nextObjectiveCount >= objectiveThreshold || spoofedOwnerName) {
        actorStatus = 'contained';
        disposition = spoofedOwnerName ? 'actor_contained_owner_spoof_attempt' : 'actor_contained_objective_threshold';
      } else {
        disposition = 'objective_strike_recorded_pr_blocked';
      }
    }

    db.prepare(`
      INSERT INTO contained_actors (actor_user_id, actor_login, status, objective_count, reason, contained_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(actor_user_id) DO UPDATE SET
        actor_login = excluded.actor_login,
        status = excluded.status,
        objective_count = excluded.objective_count,
        reason = excluded.reason,
        contained_at = COALESCE(contained_actors.contained_at, excluded.contained_at)
    `).run(
      actorUserId,
      actorLogin,
      actorStatus,
      nextObjectiveCount,
      `${ruleId}: ${String(detail).slice(0, 240)}`,
      actorStatus === 'contained' ? now : null
    );

    db.prepare(`
      INSERT INTO containment_events (event_id, actor_user_id, actor_login, evidence_kind, rule_id, pr_number, detail, disposition, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(eventId, actorUserId, actorLogin, evidenceKind, String(ruleId), prNumber, String(detail).slice(0, 500), disposition, now);

    db.exec('COMMIT');
    return {
      deduplicated: false,
      ownerProtected: false,
      spoofedOwnerLoginDetected: spoofedOwnerName,
      actorContained: actorStatus === 'contained',
      objectiveCount: nextObjectiveCount,
      prBlocked: true,
      disposition
    };
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  } finally {
    db.close();
  }
}

/**
 * Restores a contained contributor or resumes halted autonomous execution strictly via owner SEC-002 approval.
 */
export function restoreContainedActor({
  containmentDbPath,
  authDbPath,
  authId,
  actorUserId,
  rationale,
  resumeSystemHalt = false,
  now = Date.now()
}) {
  const action = resumeSystemHalt
    ? { operation: 'resume_autonomous_operations', rationale: String(rationale ?? '') }
    : { operation: 'restore_contained_actor', actorUserId, rationale: String(rationale ?? '') };
  const consumed = consumeAuthorization(authDbPath, {
    authId,
    action,
    callerId: 'owner-containment-recovery',
    now
  });

  const db = openContainmentDb(containmentDbPath);
  try {
    if (resumeSystemHalt) {
      db.prepare(`
        INSERT INTO system_state (key, value_json, updated_at)
        VALUES ('autonomous_halt', ?, ?)
        ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
      `).run(JSON.stringify({ halted: false, reason: null, restoredByAuthId: consumed.authId }), now);
      return { restored: true, autonomousHalted: false, authId: consumed.authId };
    }

    db.prepare(`
      UPDATE contained_actors
      SET status = 'restored', objective_count = 0, restored_at = ?, restored_by_auth_id = ?, restoration_note = ?
      WHERE actor_user_id = ?
    `).run(now, consumed.authId, String(rationale ?? '').slice(0, 300), actorUserId);
    return { restored: true, actorUserId, authId: consumed.authId };
  } finally {
    db.close();
  }
}

/**
 * Evaluates and optionally consumes GOV-002 Clean-PR Restricted Merge eligibility.
 * - Requires active SEC-002 grant bound to exact (repo, issueNumber, prNumber, headSha, mergeMethod: 'squash').
 * - Requires positive passing CI, deterministic policyCheck, QA (6264356), and Security (6264385) on exact headSha.
 * - Rejects contained contributors, system halts, non-squash merges, stale checks, and flagged PRs without owner override.
 */
export function evaluateRestrictedMergeGate({
  reviewDbPath,
  containmentDbPath = null,
  authDbPath,
  authId,
  overrideAuthId = null,
  overrideRationale = '',
  repo = 'Morville-Studios/project-manager-agent',
  issueNumber,
  prNumber,
  authorUserId = null,
  headSha,
  mergeMethod = 'squash',
  ciChecksPassed = false,
  ciHeadSha = null,
  policyCheck = null,
  consumeGrant = false,
  callerRole = 'integrator',
  callerAppId = registeredAgentIdentities.integrator.appId,
  now = Date.now()
}) {
  assertRoleOperationAllowed({
    role: callerRole,
    appId: callerAppId,
    operation: consumeGrant ? 'squash_merge_clean_pr' : 'verify_merge_gate'
  });

  const reasons = [];
  if (mergeMethod !== 'squash') {
    reasons.push('GOV-002 permits protected-branch squash merges only.');
  }
  if (!Number.isSafeInteger(issueNumber) || issueNumber <= 0 || !Number.isSafeInteger(prNumber) || prNumber <= 0) {
    reasons.push('Valid issueNumber and prNumber are required.');
  }
  if (typeof headSha !== 'string' || !/^[0-9a-f]{7,40}$/i.test(headSha)) {
    reasons.push('Valid hex headSha is required.');
    return { eligible: false, reasons };
  }
  const normalizedSha = headSha.toLowerCase();

  if (containmentDbPath) {
    const cStatus = getContainmentStatus(containmentDbPath);
    if (cStatus.autonomousHalted) {
      reasons.push(`Autonomous merging is halted: ${cStatus.haltReason ?? 'emergency halt'}.`);
    }
    if (authorUserId !== null) {
      const actor = cStatus.containedActors.find(a => a.actorUserId === authorUserId && a.status === 'contained');
      if (actor) reasons.push(`PR author (${actor.actorLogin}) is currently contained under SEC-001.`);
    }
  }

  if (!ciChecksPassed || (ciHeadSha && String(ciHeadSha).toLowerCase() !== normalizedSha)) {
    reasons.push('Required CI checks have not positively passed on the exact current headSha.');
  }
  if (!policyCheck || policyCheck.passed !== true) {
    reasons.push('Deterministic PR traceability/hygiene policy check has not passed.');
  }

  const clearance = summarizeRevisionClearance(reviewDbPath, { issueNumber, commitSha: normalizedSha });
  if (!clearance.qaPassed) {
    reasons.push('Missing positive QA review (morville-agent-qa, 6264356) for exact headSha.');
  }
  if (!clearance.securityPassed && !overrideAuthId) {
    reasons.push('Missing positive Security review (morville-agent-security, 6264385) for exact headSha.');
  }

  const isFlagged = Boolean(clearance.hasBlockingSecurityOnRevision || policyCheck?.requiresOwnerSecurityReview);
  const expectedAction = {
    operation: 'merge_clean_pr',
    repo,
    issueNumber,
    prNumber,
    headSha: normalizedSha,
    mergeMethod: 'squash'
  };

  const grant = authDbPath && authId ? getAuthorization(authDbPath, authId) : null;
  if (!grant || grant.status !== 'approved' || grant.expiresAt <= now) {
    reasons.push('Active approved SEC-002 merge authorization grant is missing, revoked, consumed, or expired.');
  }

  if (isFlagged) {
    if (!overrideAuthId || !overrideRationale || overrideRationale.trim().length < 8) {
      reasons.push('Security-flagged or protected-path PR blocks automated integrator merge; owner-only SEC-002 flagged_pr_override + rationale required.');
    } else {
      const ovGrant = getAuthorization(authDbPath, overrideAuthId);
      if (!ovGrant || ovGrant.status !== 'approved' || ovGrant.expiresAt <= now) {
        reasons.push('Owner SEC-002 flagged_pr_override grant is missing, unapproved, or expired.');
      }
    }
  }

  if (reasons.length > 0) {
    return { eligible: false, isFlagged, clearance, reasons };
  }

  let consumedMerge = null;
  let consumedOverride = null;
  if (consumeGrant) {
    consumedMerge = consumeAuthorization(authDbPath, {
      authId,
      action: expectedAction,
      callerId: 'morville-agent-integrator',
      now
    });
    if (isFlagged) {
      consumedOverride = consumeAuthorization(authDbPath, {
        authId: overrideAuthId,
        action: {
          operation: 'flagged_pr_override',
          repo,
          issueNumber,
          prNumber,
          headSha: normalizedSha,
          rationale: overrideRationale.trim()
        },
        callerId: 'owner-flagged-pr-exception',
        now
      });
    }
  }

  return {
    eligible: true,
    isFlagged,
    mergeMethod: 'squash',
    headSha: normalizedSha,
    integratorAppId: registeredAgentIdentities.integrator.appId,
    clearance,
    consumed: Boolean(consumedMerge?.consumed),
    overrideConsumed: Boolean(consumedOverride?.consumed),
    reasons: []
  };
}
