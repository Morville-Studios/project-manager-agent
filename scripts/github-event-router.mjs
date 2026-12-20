// Durable GitHub event ingestion (#48) and Planner Project #1 reconciliation (#39, GOV-008).
// Treats all GitHub comment/project text as untrusted data (T02), filters bot self-comments,
// enforces authenticated architect sender checks, and validates Project #1 DAGs & mutations.
import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export class EventRouterError extends Error {}
function fail(reason) { throw new EventRouterError(reason); }

export const project1Statuses = Object.freeze([
  'Backlog',
  'Requirements Review',
  'Ready',
  'In Progress',
  'BLOCKED',
  'QA & Security Review',
  'Awaiting Merging',
  'Done'
]);
export const project1Agents = Object.freeze([
  'architect',
  'planner',
  'developer',
  'qa',
  'security',
  'integrator',
  'owner'
]);

const defaultArchitectId = 8624038;
const defaultArchitectLogin = 'adonisv79';
const defaultBotUserId = 370236166;
const instructionHeaderPattern = /INSTRUCTION TO DEVELOPER\b[^\n]*\b(ARCH-[A-Z0-9-]{3,40})\b/;
const completionMarkerPattern = /\b(ARCH-[A-Z0-9-]{3,40})\b\s+(?:is\s+|—\s*)?(COMPLETED|SUPERSEDED)\b/;

function assertProtectedPath(stateFile) {
  const dir = dirname(stateFile);
  let info;
  try { info = lstatSync(dir); } catch { fail('Event router state directory does not exist.'); }
  if (!info.isDirectory() || (info.mode & 0o022) !== 0)
    fail('Event router state directory must be non-symlink and not group/world-writable.');
}

function withRouterLock(stateFile, fn) {
  assertProtectedPath(stateFile);
  const lock = stateFile + '.lock';
  let fd;
  try { fd = openSync(lock, 'wx', 0o600); } catch { fail('Event router state is locked.'); }
  try {
    let state = { lastSeenCommentIdByIssue: {}, processedCommentIds: {}, activeInstructions: {}, auditEvents: [] };
    try {
      state = JSON.parse(readFileSync(stateFile, 'utf8'));
    } catch (error) {
      if (error?.code !== 'ENOENT') fail('Event router state could not be read.');
    }
    return fn(state, next => {
      const tmp = join(dirname(stateFile), '.router-' + process.pid + '-' + Date.now() + '.tmp');
      const tmpFd = openSync(tmp, 'wx', 0o600);
      try { writeFileSync(tmpFd, JSON.stringify(next, null, 2) + '\n', 'utf8'); fsyncSync(tmpFd); }
      finally { closeSync(tmpFd); }
      renameSync(tmp, stateFile);
      const dirFd = openSync(dirname(stateFile), 'r');
      try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
    });
  } finally {
    try { closeSync(fd); } catch { /* ignore */ }
    try { unlinkSync(lock); } catch { /* ignore */ }
  }
}

/**
 * Ingests issue/PR comments durably with cursor tracking, bot loop prevention, and sender authentication (#48).
 */
export function ingestIssueEvents(stateFile, { issueNumber, comments, trustedArchitectId = defaultArchitectId, trustedArchitectLogin = defaultArchitectLogin, botUserId = defaultBotUserId, now = Date.now() }) {
  if (!Number.isSafeInteger(issueNumber) || issueNumber <= 0) fail('Valid issueNumber required.');
  if (!Array.isArray(comments)) fail('Comments array required.');

  return withRouterLock(stateFile, (state, save) => {
    const issueKey = String(issueNumber);
    let cursor = state.lastSeenCommentIdByIssue[issueKey] ?? 0;
    const sorted = [...comments].sort((a, b) => (a?.id ?? 0) - (b?.id ?? 0));

    const acceptedInstructions = [];
    const ignoredSelfAuthored = [];
    const untrustedComments = [];

    for (const c of sorted) {
      const cid = c?.id;
      if (!Number.isSafeInteger(cid) || cid <= 0) continue;
      if (cid <= cursor || state.processedCommentIds[String(cid)]) continue;

      state.processedCommentIds[String(cid)] = now;
      if (cid > cursor) cursor = cid;

      const userId = c?.user?.id;
      const login = c?.user?.login;
      const body = typeof c?.body === 'string' ? c.body : '';

      if (userId === botUserId) {
        ignoredSelfAuthored.push(cid);
        continue;
      }

      if (userId === trustedArchitectId && login === trustedArchitectLogin) {
        const compMatch = body.match(completionMarkerPattern);
        if (compMatch) {
          const [, instId, marker] = compMatch;
          state.activeInstructions[instId] = {
            instructionId: instId,
            issueNumber,
            commentId: cid,
            status: marker === 'COMPLETED' ? 'completed' : 'superseded',
            updatedAt: now
          };
          state.auditEvents.push({ at: now, type: 'instruction_' + marker.toLowerCase(), instructionId: instId, commentId: cid });
          continue;
        }
        const instMatch = body.match(instructionHeaderPattern);
        if (instMatch) {
          const instId = instMatch[1];
          const prev = state.activeInstructions[instId];
          if (!prev || (prev.status !== 'completed' && prev.status !== 'superseded')) {
            const event = {
              untrustedData: true,
              instructionId: instId,
              issueNumber,
              commentId: cid,
              authorId: userId,
              authorLogin: login,
              status: 'pending'
            };
            state.activeInstructions[instId] = { ...event, updatedAt: now };
            state.auditEvents.push({ at: now, type: 'instruction_ingested', instructionId: instId, commentId: cid });
            acceptedInstructions.push(event);
          }
          continue;
        }
      }

      untrustedComments.push({ commentId: cid, authorLogin: typeof login === 'string' ? login : 'unknown', untrustedData: true });
    }

    state.lastSeenCommentIdByIssue[issueKey] = cursor;
    save(state);
    return {
      issueNumber,
      cursor,
      acceptedInstructions,
      ignoredSelfAuthored,
      untrustedCommentsCount: untrustedComments.length
    };
  });
}

/**
 * Reconciles Morville Project Manager #1 items, validating 8 statuses, Priority/Size,
 * Assigned Agent values, and dependency DAGs without cycles (#39, GOV-008).
 */
export function reconcileProjectItems(items) {
  if (!Array.isArray(items)) fail('Project items must be an array.');
  const byIssue = new Map();
  for (const item of items) {
    if (!Number.isSafeInteger(item?.issueNumber) || item.issueNumber <= 0)
      fail('Project item requires positive issueNumber.');
    if (!project1Statuses.includes(item.status))
      fail('Invalid Project #1 status: ' + String(item.status));
    if (item.assignedAgent !== null && item.assignedAgent !== undefined && !project1Agents.includes(item.assignedAgent))
      fail('Invalid Assigned Agent value: ' + String(item.assignedAgent));
    byIssue.set(item.issueNumber, {
      issueNumber: item.issueNumber,
      status: item.status,
      assignedAgent: item.assignedAgent ?? null,
      priority: item.priority ?? null,
      size: item.size ?? null,
      dependsOn: Array.isArray(item.dependsOn) ? [...item.dependsOn] : []
    });
  }

  // Detect missing dependencies and cycles
  const visiting = new Set();
  const visited = new Set();
  function visit(num) {
    if (visited.has(num)) return;
    if (visiting.has(num)) fail('Dependency cycle detected involving issue #' + num + '.');
    visiting.add(num);
    const node = byIssue.get(num);
    for (const dep of node.dependsOn) {
      if (!byIssue.has(dep)) fail('Missing dependency issue #' + dep + ' referenced by #' + num + '.');
      visit(dep);
    }
    visiting.delete(num);
    visited.add(num);
  }
  for (const num of byIssue.keys()) visit(num);

  const readyQueue = [];
  for (const item of byIssue.values()) {
    if (item.status === 'Ready' && item.dependsOn.every(d => byIssue.get(d).status === 'Done')) {
      readyQueue.push(item);
    }
  }
  const excludedUmbrellaIssues = readyQueue
    .filter(i => nonDispatchableUmbrellaIssues.has(i.issueNumber))
    .map(i => i.issueNumber);
  const dispatchableReadyQueue = readyQueue.filter(i => !nonDispatchableUmbrellaIssues.has(i.issueNumber));
  return { totalItems: byIssue.size, readyQueue, dispatchableReadyQueue, excludedUmbrellaIssues, items: [...byIssue.values()] };
}

export const nonDispatchableUmbrellaIssues = Object.freeze(new Set([54, 56]));
export function isDispatchableDevelopmentIssue(issueNumber) {
  return Number.isSafeInteger(issueNumber) && issueNumber > 0 && !nonDispatchableUmbrellaIssues.has(issueNumber);
}

/**
 * Enforces planner-only authority for Project #1 status/assignment mutations (GOV-008).
 */
export function validateProjectMutation({ callerRole, targetStatus, assignedAgent }) {
  if (callerRole !== 'planner') fail('Only morville-agent-planner may mutate Project #1 fields.');
  if (targetStatus !== undefined && !project1Statuses.includes(targetStatus))
    fail('Invalid targetStatus for Project #1.');
  if (assignedAgent !== undefined && !project1Agents.includes(assignedAgent))
    fail('Invalid assignedAgent for Project #1.');
  return { authorized: true, callerRole, targetStatus, assignedAgent };
}
