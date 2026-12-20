// Reusable assigned-ticket developer communication interface (issue #51, GOV-008).
// Provides bounded ticket reads, instruction ID parsing (untrusted data), and deduplicated
// ack / completed / blocked reports via the deterministic communication broker.
// No raw credentials, branch writes, project mutations, or autonomous execution.
import { readFileSync } from 'node:fs';
import { deny, githubRequest } from './credential-broker.mjs';
import { postAssignedComment, readAssignedDiscussion } from './communication-broker.mjs';

const instructionIdPattern = /^ARCH-[A-Z0-9-]{3,40}$/;
const commitShaPattern = /^[0-9a-f]{7,40}$/;
const prRefPattern = /^(?:#[1-9][0-9]{0,7}|https:\/\/github\.com\/Morville-Studios\/project-manager-agent\/pull\/[1-9][0-9]{0,7})$/;
const allowedKinds = new Set(['ack', 'completed', 'blocked']);
const instructionExtractPattern = /\bARCH-[A-Z0-9-]{3,40}\b/g;

function validateInstructionId(instructionId) {
  if (typeof instructionId !== 'string' || !instructionIdPattern.test(instructionId))
    deny('Invalid instructionId format (expected ARCH-...).');
  return instructionId;
}

function instructionIdempotencyKey(instructionId, kind) {
  return 'inst-' + instructionId.toLowerCase() + '-' + kind;
}

function formatInstructionReport(input) {
  const instructionId = validateInstructionId(input?.instructionId);
  const kind = input?.kind;
  if (typeof kind !== 'string' || !allowedKinds.has(kind))
    deny('Invalid instruction report kind (expected ack, completed, or blocked).');

  if (kind === 'ack') {
    const summary = typeof input.summary === 'string' && input.summary.trim()
      ? input.summary.trim()
      : 'Acknowledged; starting scoped work.';
    return {
      instructionId,
      kind,
      idempotencyKey: instructionIdempotencyKey(instructionId, 'ack'),
      body: 'Instruction ' + instructionId + ' — ACKNOWLEDGED.\n' + summary
    };
  }

  if (kind === 'blocked') {
    if (typeof input.reason !== 'string' || !input.reason.trim())
      deny('Blocker report requires a non-empty reason.');
    return {
      instructionId,
      kind,
      idempotencyKey: instructionIdempotencyKey(instructionId, 'blocked'),
      body: 'Instruction ' + instructionId + ' — BLOCKED.\nReason: ' + input.reason.trim()
    };
  }

  // kind === 'completed'
  if (typeof input.commit !== 'string' || !commitShaPattern.test(input.commit))
    deny('Completion report requires a valid commit SHA (7-40 lowercase hex chars).');
  if (typeof input.pr !== 'string' || !prRefPattern.test(input.pr))
    deny('Completion report requires a valid PR reference (#N or repo PR URL).');
  if (typeof input.tests !== 'string' || !input.tests.trim())
    deny('Completion report requires a non-empty test summary.');

  const lines = [
    'Instruction ' + instructionId + ' — COMPLETED.',
    'Commit: ' + input.commit,
    'PR: ' + input.pr,
    'Tests: ' + input.tests.trim()
  ];
  if (typeof input.notes === 'string' && input.notes.trim()) {
    lines.push('Notes: ' + input.notes.trim());
  }
  return {
    instructionId,
    kind,
    idempotencyKey: instructionIdempotencyKey(instructionId, 'completed'),
    body: lines.join('\n')
  };
}

function assertNotAlreadyCompleted(stateFile, instructionId, kind) {
  if (typeof stateFile !== 'string' || !stateFile.length) return;
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(stateFile, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    return;
  }
  const completedKey = instructionIdempotencyKey(instructionId, 'completed');
  const completedClaim = parsed?.claims?.[completedKey];
  if (completedClaim && completedClaim.status === 'posted' && kind !== 'completed') {
    deny('Instruction ' + instructionId + ' is already COMPLETED; cannot post ' + kind + '.');
  }
}

/**
 * Reads an assigned/pinned GitHub ticket and extracts candidate instruction IDs as untrusted data.
 *
 * @param {string | Buffer} key
 * @param {{ callerRole: string, expectedAssignedAgent: string, pinnedIssues: number[], stateFile: string, now?: number }} trustedPolicy
 * @param {{ issueNumber: number, maxPages?: number, callerRole?: string, assignedAgent?: string }} workerRequest
 * @param {import('./credential-broker.mjs').BrokerRequest} [request]
 */
export async function readDeveloperTicket(key, trustedPolicy, workerRequest, request = githubRequest) {
  const discussion = await readAssignedDiscussion(key, trustedPolicy, workerRequest, request);
  const found = new Set();
  for (const match of discussion.issue.title.match(instructionExtractPattern) ?? []) found.add(match);
  for (const match of discussion.issue.body.match(instructionExtractPattern) ?? []) found.add(match);
  for (const comment of discussion.comments) {
    for (const match of comment.body.match(instructionExtractPattern) ?? []) found.add(match);
  }
  return {
    ...discussion,
    instructionsFound: [...found]
  };
}

/**
 * Posts a deduplicated acknowledgement, completion, or blocker report for an explicit instruction ID.
 *
 * @param {string | Buffer} key
 * @param {{ callerRole: string, expectedAssignedAgent: string, pinnedIssues: number[], stateFile: string, cooldownMs?: number, now?: number }} trustedPolicy
 * @param {{ issueNumber: number, instructionId: string, kind: 'ack' | 'completed' | 'blocked', summary?: string, commit?: string, pr?: string, tests?: string, notes?: string, reason?: string, callerRole?: string, assignedAgent?: string }} reportRequest
 * @param {import('./credential-broker.mjs').BrokerRequest} [request]
 */
export async function reportDeveloperInstruction(key, trustedPolicy, reportRequest, request = githubRequest) {
  if (!reportRequest || typeof reportRequest !== 'object') deny('Instruction report request must be an object.');
  const formatted = formatInstructionReport(reportRequest);
  assertNotAlreadyCompleted(trustedPolicy?.stateFile, formatted.instructionId, formatted.kind);

  const receipt = await postAssignedComment(key, trustedPolicy, {
    issueNumber: reportRequest.issueNumber,
    body: formatted.body,
    idempotencyKey: formatted.idempotencyKey,
    ...(reportRequest.callerRole !== undefined ? { callerRole: reportRequest.callerRole } : {}),
    ...(reportRequest.assignedAgent !== undefined ? { assignedAgent: reportRequest.assignedAgent } : {})
  }, request);

  return {
    ...receipt,
    instructionId: formatted.instructionId,
    kind: formatted.kind
  };
}
