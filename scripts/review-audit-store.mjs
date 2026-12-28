// Protected append-only QA & Security review audit store and 5-App role separation (#6, #39; GOV-003, GOV-004, GOV-007, T12).
// Preserves revision-bound findings outside contributor-writable branches, redacts secrets from public reports,
// prevents cross-role impersonation, and retains prior failures across retests without erasing history.
import { chmodSync, lstatSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export class ReviewAuditError extends Error {}
function deny(reason) { throw new ReviewAuditError(reason); }

export const protectedOwnerIdentity = Object.freeze({
  userId: 8624038,
  login: 'adonisv79'
});

export const registeredAgentIdentities = Object.freeze({
  planner: Object.freeze({
    role: 'planner',
    appId: 6262730,
    appSlug: 'morville-agent-planner',
    allowedOperations: Object.freeze(['read_project', 'update_project_fields', 'post_planning_comment'])
  }),
  developer: Object.freeze({
    role: 'developer',
    appId: 6264319,
    appSlug: 'morville-agent-developer',
    allowedOperations: Object.freeze(['read_assigned_issue', 'post_developer_report', 'push_working_branch', 'open_pr'])
  }),
  qa: Object.freeze({
    role: 'qa',
    appId: 6264356,
    appSlug: 'morville-agent-qa',
    allowedOperations: Object.freeze(['read_pr_and_issue', 'record_qa_finding', 'post_qa_report'])
  }),
  security: Object.freeze({
    role: 'security',
    appId: 6264385,
    appSlug: 'morville-agent-security',
    allowedOperations: Object.freeze(['read_pr_and_issue', 'record_security_finding', 'post_security_report', 'evaluate_containment'])
  }),
  integrator: Object.freeze({
    role: 'integrator',
    appId: 6264417,
    appSlug: 'morville-agent-integrator',
    allowedOperations: Object.freeze(['verify_merge_gate', 'squash_merge_clean_pr'])
  })
});

const secretRedactionPatterns = [
  /\b(ghp|ghs|gho|ghu|github_pat)_[A-Za-z0-9_.-]{10,}\b/g,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]+=*\b/gi
];

export function redactSensitiveReportText(text) {
  let out = String(text ?? '');
  for (const re of secretRedactionPatterns) {
    out = out.replace(re, '[REDACTED-SECRET]');
  }
  return out.slice(0, 2000);
}

/**
 * Enforces strict 5-App boundary allowlists and rejects cross-role impersonation (GOV-004, GOV-007).
 */
export function assertRoleOperationAllowed({ role, appId, operation }) {
  const spec = registeredAgentIdentities[role];
  if (!spec) deny(`Unknown automation role '${String(role)}'.`);
  if (appId !== undefined && Number(appId) !== spec.appId) {
    deny(`Cross-role App ID mismatch: role '${role}' requires appId ${spec.appId}, got ${String(appId)}.`);
  }
  if (!spec.allowedOperations.includes(operation)) {
    deny(`Operation '${String(operation)}' is forbidden for role '${role}' (${spec.appSlug}).`);
  }
  return spec;
}

function openReviewDb(dbPath) {
  if (typeof dbPath !== 'string' || !dbPath.length) deny('Protected review dbPath is required.');
  const dir = dirname(dbPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const info = lstatSync(dir);
  if (!info.isDirectory() || (info.mode & 0o022) !== 0) {
    deny('Review audit directory must be non-symlink and private (0700).');
  }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS review_findings (
      finding_id INTEGER PRIMARY KEY AUTOINCREMENT,
      issue_number INTEGER NOT NULL,
      pr_number INTEGER,
      task_id TEXT NOT NULL,
      commit_sha TEXT NOT NULL,
      reviewer_role TEXT NOT NULL,
      reviewer_app_id INTEGER NOT NULL,
      reviewer_slug TEXT NOT NULL,
      verdict TEXT NOT NULL,
      blocking_security INTEGER NOT NULL DEFAULT 0,
      redacted_findings TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_review_issue_sha ON review_findings(issue_number, commit_sha);
  `);
  try { chmodSync(dbPath, 0o600); } catch { /* ignore */ }
  return db;
}

/**
 * Appends an immutable revision-bound QA or Security review finding (GOV-003, GOV-007, T12).
 * Prior findings are never overwritten or deleted when later retests pass on a new commitSha.
 */
export function recordReviewFinding(dbPath, {
  issueNumber,
  prNumber = null,
  taskId = 'milestone',
  commitSha,
  reviewerRole,
  reviewerAppId,
  verdict,
  findings,
  blockingSecurity = false,
  now = Date.now()
}) {
  if (!Number.isSafeInteger(issueNumber) || issueNumber <= 0) deny('Valid issueNumber is required.');
  if (prNumber !== null && (!Number.isSafeInteger(prNumber) || prNumber <= 0)) deny('prNumber must be null or positive integer.');
  if (typeof commitSha !== 'string' || !/^[0-9a-f]{7,40}$/i.test(commitSha)) deny('Valid hex commitSha is required.');
  if (reviewerRole !== 'qa' && reviewerRole !== 'security') {
    deny('Only independent qa or security reviewer roles may record validation findings.');
  }
  if (verdict !== 'PASS' && verdict !== 'FAIL') deny('Review verdict must be PASS or FAIL.');

  const op = reviewerRole === 'qa' ? 'record_qa_finding' : 'record_security_finding';
  const spec = assertRoleOperationAllowed({
    role: reviewerRole,
    appId: reviewerAppId ?? registeredAgentIdentities[reviewerRole].appId,
    operation: op
  });

  const redacted = redactSensitiveReportText(findings);
  const isBlockingSec = reviewerRole === 'security' && (Boolean(blockingSecurity) || verdict === 'FAIL');

  const db = openReviewDb(dbPath);
  try {
    const res = db.prepare(`
      INSERT INTO review_findings (
        issue_number, pr_number, task_id, commit_sha, reviewer_role, reviewer_app_id,
        reviewer_slug, verdict, blocking_security, redacted_findings, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      issueNumber,
      prNumber,
      String(taskId).slice(0, 64),
      commitSha.toLowerCase(),
      reviewerRole,
      spec.appId,
      spec.appSlug,
      verdict,
      isBlockingSec ? 1 : 0,
      redacted,
      now
    );
    return {
      findingId: Number(res.lastInsertRowid),
      issueNumber,
      prNumber,
      taskId: String(taskId).slice(0, 64),
      commitSha: commitSha.toLowerCase(),
      reviewerRole,
      reviewerAppId: spec.appId,
      reviewerSlug: spec.appSlug,
      verdict,
      blockingSecurity: isBlockingSec,
      redactedFindings: redacted,
      createdAt: now
    };
  } finally {
    db.close();
  }
}

export function listReviewFindings(dbPath, { issueNumber, commitSha, limit = 100 } = {}) {
  const db = openReviewDb(dbPath);
  try {
    let rows;
    if (issueNumber && commitSha) {
      rows = db.prepare(`
        SELECT * FROM review_findings
        WHERE issue_number = ? AND commit_sha = ?
        ORDER BY finding_id DESC LIMIT ?
      `).all(issueNumber, String(commitSha).toLowerCase(), limit);
    } else if (issueNumber) {
      rows = db.prepare(`
        SELECT * FROM review_findings
        WHERE issue_number = ?
        ORDER BY finding_id DESC LIMIT ?
      `).all(issueNumber, limit);
    } else {
      rows = db.prepare(`SELECT * FROM review_findings ORDER BY finding_id DESC LIMIT ?`).all(limit);
    }
    return rows.map(r => ({
      findingId: r.finding_id,
      issueNumber: r.issue_number,
      prNumber: r.pr_number,
      taskId: r.task_id,
      commitSha: r.commit_sha,
      reviewerRole: r.reviewer_role,
      reviewerAppId: r.reviewer_app_id,
      reviewerSlug: r.reviewer_slug,
      verdict: r.verdict,
      blockingSecurity: Boolean(r.blocking_security),
      redactedFindings: r.redacted_findings,
      createdAt: r.created_at
    }));
  } finally {
    db.close();
  }
}

/**
 * Evaluates whether an exact commitSha has positive QA (6264356) AND Security (6264385) clearance,
 * while preserving visibility into historical failed revisions (GOV-002, GOV-003, GOV-007, T12).
 */
export function summarizeRevisionClearance(dbPath, { issueNumber, commitSha }) {
  if (!Number.isSafeInteger(issueNumber) || issueNumber <= 0) deny('Valid issueNumber is required.');
  if (typeof commitSha !== 'string' || !/^[0-9a-f]{7,40}$/i.test(commitSha)) deny('Valid hex commitSha is required.');
  const sha = commitSha.toLowerCase();
  const allForIssue = listReviewFindings(dbPath, { issueNumber, limit: 500 });
  const onRevision = allForIssue.filter(f => f.commitSha === sha);
  const latestByRole = {};
  for (const f of onRevision) {
    if (!latestByRole[f.reviewerRole]) latestByRole[f.reviewerRole] = f;
  }

  const qa = latestByRole.qa ?? null;
  const security = latestByRole.security ?? null;
  const qaPassed = Boolean(qa && qa.verdict === 'PASS' && qa.reviewerAppId === registeredAgentIdentities.qa.appId);
  const securityPassed = Boolean(security && security.verdict === 'PASS' && !security.blockingSecurity && security.reviewerAppId === registeredAgentIdentities.security.appId);
  const hasBlockingSecurityOnRevision = onRevision.some(f => f.blockingSecurity);
  const historicalFailuresCount = allForIssue.filter(f => f.verdict === 'FAIL').length;

  return {
    issueNumber,
    commitSha: sha,
    qaPassed,
    securityPassed,
    cleanForRevision: qaPassed && securityPassed && !hasBlockingSecurityOnRevision,
    hasBlockingSecurityOnRevision,
    qaReceipt: qa,
    securityReceipt: security,
    historicalFailuresCount,
    totalFindingsForIssue: allForIssue.length
  };
}

/**
 * Produces a redacted, attribution-tagged public GitHub comment body for QA or Security (GOV-003).
 */
export function formatRedactedReviewerComment(finding) {
  const op = finding.reviewerRole === 'qa' ? 'post_qa_report' : 'post_security_report';
  const spec = assertRoleOperationAllowed({
    role: finding.reviewerRole,
    appId: finding.reviewerAppId,
    operation: op
  });
  return [
    `[${spec.appSlug} · appId ${spec.appId}] **${finding.reviewerRole.toUpperCase()} Review: ${finding.verdict}**`,
    `- Issue: #${finding.issueNumber} | Revision: \`${finding.commitSha.slice(0, 12)}\` | Task: \`${finding.taskId}\``,
    `- Blocking Security Flag: \`${Boolean(finding.blockingSecurity)}\``,
    `- Redacted Findings: ${redactSensitiveReportText(finding.redactedFindings)}`
  ].join('\n');
}
