// Reusable assigned-ticket developer communication interface (issue #51, GOV-008).
// Binds reporting to trustedPolicy.pinnedInstruction (issue, instructionId, revision, authenticated architect comment).
// Candidate IDs in arbitrary text remain untrustedMentions and never confer authorization.
// No raw credentials, branch writes, project mutations, or autonomous execution.
import { brokerConfig, deny, githubRequest } from './credential-broker.mjs';
import { postAssignedComment, readAssignedDiscussion } from './communication-broker.mjs';

export const trustedArchitectIdentity = Object.freeze({
  authorId: 8624038,
  authorLogin: 'adonisv79'
});
const { repoId } = brokerConfig;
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

function validatePinnedInstruction(trustedPolicy) {
  const pin = trustedPolicy?.pinnedInstruction;
  if (!pin || typeof pin !== 'object') deny('Trusted pinnedInstruction binding is required.');
  const instructionId = validateInstructionId(pin.instructionId);
  if (!Number.isSafeInteger(pin.commentId) || pin.commentId <= 0)
    deny('Trusted pinnedInstruction.commentId must be a positive integer.');
  if (!Number.isSafeInteger(pin.expectedAuthorId) || pin.expectedAuthorId <= 0)
    deny('Trusted pinnedInstruction.expectedAuthorId must be a positive integer.');
  if (typeof pin.expectedAuthorLogin !== 'string' || !pin.expectedAuthorLogin.trim())
    deny('Trusted pinnedInstruction.expectedAuthorLogin is required.');
  if (!Number.isSafeInteger(pin.revision) || pin.revision <= 0)
    deny('Trusted pinnedInstruction.revision must be a positive integer.');
  return {
    instructionId,
    commentId: pin.commentId,
    expectedAuthorId: pin.expectedAuthorId,
    expectedAuthorLogin: pin.expectedAuthorLogin,
    revision: pin.revision,
    superseded: Boolean(pin.superseded)
  };
}

export function instructionIdempotencyKey(issueNumber, instructionId, revision, kind) {
  return 'r' + repoId + '-i' + issueNumber + '-' + instructionId.toLowerCase() + '-v' + revision + '-' + kind;
}

function formatInstructionReport(input, revision) {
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
      body: 'Instruction ' + instructionId + ' (v' + revision + ') — ACKNOWLEDGED.\n' + summary
    };
  }

  if (kind === 'blocked') {
    if (typeof input.reason !== 'string' || !input.reason.trim())
      deny('Blocker report requires a non-empty reason.');
    return {
      instructionId,
      kind,
      body: 'Instruction ' + instructionId + ' (v' + revision + ') — BLOCKED.\nReason: ' + input.reason.trim()
    };
  }

  if (typeof input.commit !== 'string' || !commitShaPattern.test(input.commit))
    deny('Completion report requires a valid commit SHA (7-40 lowercase hex chars).');
  if (typeof input.pr !== 'string' || !prRefPattern.test(input.pr))
    deny('Completion report requires a valid PR reference (#N or repo PR URL).');
  if (typeof input.tests !== 'string' || !input.tests.trim())
    deny('Completion report requires a non-empty test summary.');

  const lines = [
    'Instruction ' + instructionId + ' (v' + revision + ') — COMPLETED.',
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
    body: lines.join('\n')
  };
}

/**
 * Reads an assigned/pinned GitHub ticket, verifies the authenticated architect comment matching
 * trustedPolicy.pinnedInstruction, and frames all content as untrusted data.
 *
 * @param {string | Buffer} key
 * @param {{ callerRole: string, expectedAssignedAgent: string, pinnedIssues: number[], pinnedInstruction: { instructionId: string, commentId: number, expectedAuthorId: number, expectedAuthorLogin: string, revision: number, superseded?: boolean }, stateFile: string, now?: number }} trustedPolicy
 * @param {{ issueNumber: number, maxPages?: number, callerRole?: string, assignedAgent?: string }} workerRequest
 * @param {import('./credential-broker.mjs').BrokerRequest} [request]
 */
export async function readDeveloperTicket(key, trustedPolicy, workerRequest, request = githubRequest) {
  const pin = validatePinnedInstruction(trustedPolicy);
  const discussion = await readAssignedDiscussion(key, trustedPolicy, workerRequest, request);

  const untrustedMentions = new Set();
  for (const match of discussion.issue.title.match(instructionExtractPattern) ?? []) untrustedMentions.add(match);
  for (const match of discussion.issue.body.match(instructionExtractPattern) ?? []) untrustedMentions.add(match);
  for (const comment of discussion.comments) {
    for (const match of comment.body.match(instructionExtractPattern) ?? []) untrustedMentions.add(match);
  }

  const matchedComment = discussion.comments.find(c =>
    c.id === pin.commentId &&
    c.authorId === pin.expectedAuthorId &&
    c.author === pin.expectedAuthorLogin &&
    c.body.includes(pin.instructionId)
  );

  return {
    ...discussion,
    untrustedMentions: [...untrustedMentions],
    trustedInstructionMatch: matchedComment
      ? {
          verified: true,
          instructionId: pin.instructionId,
          revision: pin.revision,
          commentId: matchedComment.id,
          authorId: matchedComment.authorId,
          author: matchedComment.author,
          superseded: pin.superseded
        }
      : {
          verified: false,
          instructionId: pin.instructionId,
          revision: pin.revision,
          superseded: pin.superseded
        }
  };
}

/**
 * Posts a deduplicated acknowledgement, completion, or blocker report bound to trustedPolicy.pinnedInstruction.
 * Enforces lifecycle transitions atomically inside postAssignedComment's locked state transaction.
 *
 * @param {string | Buffer} key
 * @param {{ callerRole: string, expectedAssignedAgent: string, pinnedIssues: number[], pinnedInstruction: { instructionId: string, commentId: number, expectedAuthorId: number, expectedAuthorLogin: string, revision: number, superseded?: boolean }, stateFile: string, cooldownMs?: number, now?: number }} trustedPolicy
 * @param {{ issueNumber: number, instructionId: string, revision?: number, kind: 'ack' | 'completed' | 'blocked', summary?: string, commit?: string, pr?: string, tests?: string, notes?: string, reason?: string, callerRole?: string, assignedAgent?: string }} reportRequest
 * @param {import('./credential-broker.mjs').BrokerRequest} [request]
 */
export async function reportDeveloperInstruction(key, trustedPolicy, reportRequest, request = githubRequest) {
  if (!reportRequest || typeof reportRequest !== 'object') deny('Instruction report request must be an object.');
  const pin = validatePinnedInstruction(trustedPolicy);
  if (pin.superseded) deny('Pinned instruction ' + pin.instructionId + ' v' + pin.revision + ' is superseded.');

  const formatted = formatInstructionReport(reportRequest, pin.revision);
  if (formatted.instructionId !== pin.instructionId)
    deny('Requested instructionId does not match trusted pinnedInstruction.');
  if (reportRequest.revision !== undefined && reportRequest.revision !== pin.revision)
    deny('Requested revision does not match trusted pinnedInstruction.');

  const issueNumber = reportRequest.issueNumber;
  if (reportRequest.verifyBeforeReport) {
    const ticket = await readDeveloperTicket(key, trustedPolicy, { issueNumber }, request);
    if (!ticket.trustedInstructionMatch.verified)
      deny('Authenticated architect instruction comment could not be verified on GitHub.');
  }

  const idempotencyKey = instructionIdempotencyKey(issueNumber, pin.instructionId, pin.revision, formatted.kind);
  const completedKey = instructionIdempotencyKey(issueNumber, pin.instructionId, pin.revision, 'completed');
  const blockedKey = instructionIdempotencyKey(issueNumber, pin.instructionId, pin.revision, 'blocked');
  const stalePrefix = 'r' + repoId + '-i' + issueNumber + '-' + pin.instructionId.toLowerCase() + '-v';

  let wasBlocked = false;
  const lockPrecondition = state => {
    for (const keyName of Object.keys(state.claims)) {
      if (keyName.startsWith(stalePrefix)) {
        const rest = keyName.slice(stalePrefix.length);
        const revNum = Number(rest.split('-')[0]);
        if (Number.isSafeInteger(revNum) && revNum > pin.revision) {
          deny('Instruction ' + pin.instructionId + ' v' + pin.revision + ' is stale; newer revision v' + revNum + ' exists.');
        }
      }
    }
    const completedClaim = state.claims[completedKey];
    if (completedClaim && ['posted', 'claimed', 'uncertain'].includes(completedClaim.status) && formatted.kind !== 'completed') {
      deny('Instruction ' + pin.instructionId + ' v' + pin.revision + ' is already COMPLETED; cannot post ' + formatted.kind + '.');
    }
    const blockedClaim = state.claims[blockedKey];
    if (blockedClaim && blockedClaim.status === 'posted') {
      if (formatted.kind === 'ack') deny('Instruction ' + pin.instructionId + ' v' + pin.revision + ' is BLOCKED; cannot post ack.');
      if (formatted.kind === 'completed') wasBlocked = true;
    }
  };

  const receipt = await postAssignedComment(key, trustedPolicy, {
    issueNumber,
    body: formatted.body,
    idempotencyKey,
    ...(reportRequest.callerRole !== undefined ? { callerRole: reportRequest.callerRole } : {}),
    ...(reportRequest.assignedAgent !== undefined ? { assignedAgent: reportRequest.assignedAgent } : {})
  }, request, lockPrecondition);

  return {
    ...receipt,
    instructionId: pin.instructionId,
    revision: pin.revision,
    kind: formatted.kind,
    ...(formatted.kind === 'completed' ? { transitionFromBlocked: wasBlocked } : {})
  };
}
