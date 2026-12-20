// Local architect-led milestone orchestration MVP (issue #54, GOV-009).
// Sequential by default, durable task/event lifecycle, role separation, bounded retries, and local-only execution.
// Preserves SEC-002 (no autonomous merges/privileged writes) and SEC-003 (no raw credentials).
import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export class OrchestratorError extends Error {}
function fail(reason) { throw new OrchestratorError(reason); }

const maxTasksPerMilestone = 12;
const defaultMaxAttempts = 2;
const redactPatterns = [
  /gh[pousr]_[A-Za-z0-9_.-]{8,}/g,
  /github_pat_[A-Za-z0-9_]{10,}/g,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*/g,
  /Bearer\s+[A-Za-z0-9._-]{12,}/gi,
  /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g
];

function sanitizeDetail(text) {
  if (typeof text !== 'string') return '';
  let out = text.replace(/[\x00-\x1F\x7F]+/g, ' ').trim();
  for (const pattern of redactPatterns) out = out.replace(pattern, '[REDACTED]');
  return out.length > 300 ? out.slice(0, 300) + '...' : out;
}

function assertProtectedStatePaths(stateFile) {
  if (typeof stateFile !== 'string' || !stateFile.length) fail('Protected stateFile path is required.');
  const dir = dirname(stateFile);
  const uid = process.getuid ? process.getuid() : null;
  let dirInfo;
  try { dirInfo = lstatSync(dir); } catch { fail('Orchestrator state directory does not exist.'); }
  if (!dirInfo.isDirectory() || (dirInfo.mode & 0o022) !== 0)
    fail('Orchestrator state directory must be non-symlink and not group/world-writable.');
  if (uid !== null && dirInfo.uid !== uid && dirInfo.uid !== 0)
    fail('Orchestrator state directory ownership is not trusted.');

  let fileInfo;
  try { fileInfo = lstatSync(stateFile); } catch (error) {
    if (error?.code === 'ENOENT') return;
    fail('Orchestrator state file metadata could not be inspected.');
  }
  if (!fileInfo.isFile() || (fileInfo.mode & 0o077) !== 0)
    fail('Orchestrator state file must be a regular file with 0600 permissions.');
  if (uid !== null && fileInfo.uid !== uid && fileInfo.uid !== 0)
    fail('Orchestrator state file ownership is not trusted.');
}

function persistAtomically(stateFile, nextState) {
  const dir = dirname(stateFile);
  const tmp = join(dir, '.orch-' + process.pid + '-' + Date.now() + '.tmp');
  const tmpFd = openSync(tmp, 'wx', 0o600);
  try {
    writeFileSync(tmpFd, JSON.stringify(nextState, null, 2) + '\n', 'utf8');
    fsyncSync(tmpFd);
  } finally {
    closeSync(tmpFd);
  }
  renameSync(tmp, stateFile);
  const dirFd = openSync(dir, 'r');
  try { fsyncSync(dirFd); }
  finally { closeSync(dirFd); }
}

function withOrchestratorLock(stateFile, fn) {
  assertProtectedStatePaths(stateFile);
  const lockFile = stateFile + '.lock';
  let fd;
  try {
    fd = openSync(lockFile, 'wx', 0o600);
  } catch {
    fail('Orchestrator state is locked; concurrent modification blocked.');
  }
  try {
    let state = null;
    try {
      state = JSON.parse(readFileSync(stateFile, 'utf8'));
    } catch (error) {
      if (error?.code !== 'ENOENT') fail('Orchestrator state could not be read.');
    }
    return fn(state, nextState => persistAtomically(stateFile, nextState));
  } finally {
    try { closeSync(fd); } catch { /* ignore */ }
    try { unlinkSync(lockFile); } catch { /* ignore */ }
  }
}

function appendEvent(state, type, actorRole, detail, taskId, now) {
  state.seq += 1;
  state.events.push({
    seq: state.seq,
    at: now,
    type,
    actorRole,
    ...(taskId ? { taskId } : {}),
    detail: sanitizeDetail(detail)
  });
}

function assertMilestoneMutable(state) {
  if (!state || !state.milestone) fail('Milestone is not initialized.');
  if (state.milestone.status === 'escalated') fail('Milestone is escalated; Chief Architect or Owner resolution required.');
  if (state.milestone.status === 'completed') fail('Milestone is already completed.');
}

/**
 * Initializes a bounded milestone and decomposes its tasks (idempotent by milestoneId).
 *
 * @param {string} stateFile
 * @param {{ milestoneId: string, issueNumber: number, title: string, tasks: Array<{ taskId: string, title: string, maxAttempts?: number }>, now?: number }} spec
 */
export function initializeMilestone(stateFile, spec) {
  if (!spec || typeof spec.milestoneId !== 'string' || !spec.milestoneId.trim()) fail('Valid milestoneId is required.');
  if (!Number.isSafeInteger(spec.issueNumber) || spec.issueNumber <= 0) fail('Valid positive issueNumber is required.');
  if (!Array.isArray(spec.tasks) || spec.tasks.length < 1 || spec.tasks.length > maxTasksPerMilestone)
    fail('Milestone must contain between 1 and ' + maxTasksPerMilestone + ' tasks.');

  const now = spec.now ?? Date.now();
  return withOrchestratorLock(stateFile, (existing, save) => {
    if (existing) {
      if (existing.milestone?.milestoneId !== spec.milestoneId)
        fail('State file already belongs to a different milestone.');
      return { initialized: false, replayed: true, milestone: existing.milestone };
    }
    const tasks = {};
    const taskOrder = [];
    for (const t of spec.tasks) {
      if (!t || typeof t.taskId !== 'string' || !t.taskId.trim() || tasks[t.taskId])
        fail('Unique taskId is required for each milestone task.');
      const maxAttempts = t.maxAttempts ?? defaultMaxAttempts;
      if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 5)
        fail('Invalid maxAttempts bound.');
      taskOrder.push(t.taskId);
      tasks[t.taskId] = {
        taskId: t.taskId,
        title: sanitizeDetail(t.title ?? t.taskId),
        assignedRole: 'developer',
        status: 'pending',
        leaseToken: null,
        commitSha: null,
        attemptCount: 0,
        maxAttempts,
        summary: null,
        evidence: null,
        qaVerdict: null,
        securityVerdict: null,
        reviewedCommitSha: null,
        updatedAt: now
      };
    }
    const state = {
      seq: 0,
      milestone: {
        milestoneId: spec.milestoneId,
        issueNumber: spec.issueNumber,
        title: sanitizeDetail(spec.title ?? spec.milestoneId),
        status: 'in_progress',
        createdAt: now,
        updatedAt: now
      },
      taskOrder,
      tasks,
      processedEventKeys: {},
      backlogItems: [],
      events: []
    };
    appendEvent(state, 'milestone_initialized', 'local_architect', 'Decomposed ' + taskOrder.length + ' sequential tasks.', undefined, now);
    save(state);
    return { initialized: true, replayed: false, milestone: state.milestone };
  });
}

/**
 * Claims the next pending task sequentially, issuing a fencing leaseToken.
 * Refuses to claim if any task is already claimed (sequential-by-default invariant).
 *
 * @param {string} stateFile
 * @param {{ actorRole: string, eventKey: string, now?: number }} opts
 */
export function claimNextTask(stateFile, opts) {
  if (!opts || opts.actorRole !== 'local_architect') fail('Only local_architect may dispatch/claim tasks.');
  if (typeof opts.eventKey !== 'string' || !opts.eventKey.trim()) fail('Durable eventKey is required.');
  const now = opts.now ?? Date.now();

  return withOrchestratorLock(stateFile, (state, save) => {
    assertMilestoneMutable(state);
    if (state.processedEventKeys[opts.eventKey]) {
      return state.processedEventKeys[opts.eventKey];
    }
    const active = state.taskOrder.find(id => state.tasks[id].status === 'claimed');
    if (active) fail('Sequential execution violation: task ' + active + ' is already claimed.');

    const nextId = state.taskOrder.find(id => state.tasks[id].status === 'pending');
    if (!nextId) return { claimed: false, taskId: null, leaseToken: null };

    const task = state.tasks[nextId];
    task.attemptCount += 1;
    task.status = 'claimed';
    task.leaseToken = 'lease-' + (state.seq + 1) + '-' + nextId;
    task.qaVerdict = null;
    task.securityVerdict = null;
    task.updatedAt = now;
    state.milestone.updatedAt = now;

    appendEvent(state, 'task_claimed', 'local_architect', 'Claimed attempt ' + task.attemptCount + '/' + task.maxAttempts, nextId, now);
    const receipt = {
      claimed: true,
      taskId: nextId,
      leaseToken: task.leaseToken,
      attemptCount: task.attemptCount,
      previousFeedback: task.lastReviewFeedback ?? null
    };
    state.processedEventKeys[opts.eventKey] = receipt;
    save(state);
    return receipt;
  });
}

/**
 * Records developer implementation evidence using the exact fencing leaseToken.
 *
 * @param {string} stateFile
 * @param {{ actorRole: string, taskId: string, leaseToken: string, summary: string, evidence: string, eventKey: string, now?: number }} opts
 */
export function completeTaskImplementation(stateFile, opts) {
  if (!opts || opts.actorRole !== 'developer') fail('Only developer may submit implementation results.');
  if (typeof opts.eventKey !== 'string' || !opts.eventKey.trim()) fail('Durable eventKey is required.');
  if (typeof opts.evidence !== 'string' || !opts.evidence.trim()) fail('Test/verification evidence is required.');
  const now = opts.now ?? Date.now();

  return withOrchestratorLock(stateFile, (state, save) => {
    assertMilestoneMutable(state);
    if (state.processedEventKeys[opts.eventKey]) return state.processedEventKeys[opts.eventKey];

    const task = state.tasks[opts.taskId];
    if (!task) fail('Unknown taskId.');
    if (task.status !== 'claimed' || task.leaseToken !== opts.leaseToken)
      fail('Invalid task state or fencing leaseToken.');

    task.status = 'implemented';
    task.leaseToken = null;
    task.commitSha = typeof opts.commitSha === 'string' && opts.commitSha.trim() ? opts.commitSha.trim() : null;
    task.summary = sanitizeDetail(opts.summary ?? '');
    task.evidence = sanitizeDetail(opts.evidence);
    task.qaVerdict = null;
    task.securityVerdict = null;
    task.reviewedCommitSha = null;
    task.updatedAt = now;
    state.milestone.updatedAt = now;

    appendEvent(state, 'task_implemented', 'developer', task.evidence, task.taskId, now);
    const receipt = { taskId: task.taskId, status: task.status, commitSha: task.commitSha };
    state.processedEventKeys[opts.eventKey] = receipt;
    save(state);
    return receipt;
  });
}

/**
 * Submits an independent QA or Security review verdict.
 * Enforces role separation (GOV-004) and triggers corrective iteration or fail-closed escalation.
 *
 * @param {string} stateFile
 * @param {{ actorRole: 'qa' | 'security', taskId: string, verdict: 'PASS' | 'FAIL', findings: string, securityEscalation?: boolean, eventKey: string, now?: number }} opts
 */
export function submitReviewVerdict(stateFile, opts) {
  if (!opts || (opts.actorRole !== 'qa' && opts.actorRole !== 'security'))
    fail('Only independent qa or security roles may submit review verdicts.');
  if (opts.verdict !== 'PASS' && opts.verdict !== 'FAIL') fail('Verdict must be PASS or FAIL.');
  if (typeof opts.eventKey !== 'string' || !opts.eventKey.trim()) fail('Durable eventKey is required.');
  const now = opts.now ?? Date.now();

  return withOrchestratorLock(stateFile, (state, save) => {
    assertMilestoneMutable(state);
    if (state.processedEventKeys[opts.eventKey]) return state.processedEventKeys[opts.eventKey];

    const task = state.tasks[opts.taskId];
    if (!task) fail('Unknown taskId.');
    if (!['implemented', 'qa_passed', 'security_passed'].includes(task.status))
      fail('Task is not awaiting review.');
    if (task.commitSha && opts.commitSha !== task.commitSha)
      fail('Stale or mismatched review commitSha (expected ' + task.commitSha + ').');
    if (task.commitSha) task.reviewedCommitSha = task.commitSha;

    if (opts.actorRole === 'qa') {
      if (task.qaVerdict !== null) fail('QA verdict already recorded for this attempt.');
      task.qaVerdict = opts.verdict;
    } else {
      if (task.securityVerdict !== null) fail('Security verdict already recorded for this attempt.');
      task.securityVerdict = opts.verdict;
    }

    if (opts.verdict === 'FAIL') {
      task.lastReviewFeedback = sanitizeDetail(`${opts.actorRole}: ${opts.findings ?? ''}`);
      if (opts.securityEscalation || task.attemptCount >= task.maxAttempts) {
        task.status = 'escalated';
        state.milestone.status = 'escalated';
        appendEvent(state, 'milestone_escalated', opts.actorRole, opts.findings, task.taskId, now);
      } else {
        task.status = 'pending';
        appendEvent(state, 'corrective_iteration_queued', opts.actorRole, opts.findings, task.taskId, now);
      }
    } else {
      if (task.qaVerdict === 'PASS' && task.securityVerdict === 'PASS') {
        task.status = 'verified';
      } else if (task.qaVerdict === 'PASS') {
        task.status = 'qa_passed';
      } else {
        task.status = 'security_passed';
      }
      appendEvent(state, opts.actorRole + '_review_passed', opts.actorRole, opts.findings, task.taskId, now);
    }

    task.updatedAt = now;
    state.milestone.updatedAt = now;
    const receipt = { taskId: task.taskId, status: task.status, milestoneStatus: state.milestone.status };
    state.processedEventKeys[opts.eventKey] = receipt;
    save(state);
    return receipt;
  });
}

/**
 * Records a noncritical backlog item without blocking milestone delivery.
 *
 * @param {string} stateFile
 * @param {{ actorRole: string, title: string, category: string, eventKey: string, now?: number }} opts
 */
export function recordBacklogItem(stateFile, opts) {
  if (!opts || opts.actorRole !== 'local_architect') fail('Only local_architect may record milestone backlog items.');
  if (typeof opts.eventKey !== 'string' || !opts.eventKey.trim()) fail('Durable eventKey is required.');
  const now = opts.now ?? Date.now();
  return withOrchestratorLock(stateFile, (state, save) => {
    assertMilestoneMutable(state);
    if (state.processedEventKeys[opts.eventKey]) return state.processedEventKeys[opts.eventKey];
    const item = { title: sanitizeDetail(opts.title), category: sanitizeDetail(opts.category), recordedAt: now };
    state.backlogItems.push(item);
    appendEvent(state, 'backlog_recorded', 'local_architect', item.title, undefined, now);
    state.processedEventKeys[opts.eventKey] = item;
    save(state);
    return item;
  });
}

/**
 * Finalizes milestone evidence package once all tasks are verified (never auto-merges or pushes to main).
 *
 * @param {string} stateFile
 * @param {{ now?: number }} [opts]
 */
export function buildMilestoneEvidencePackage(stateFile, opts = {}) {
  const now = opts.now ?? Date.now();
  return withOrchestratorLock(stateFile, (state, save) => {
    if (!state) fail('Milestone is not initialized.');
    const allVerified = state.taskOrder.every(id => state.tasks[id].status === 'verified');
    if (state.milestone.status !== 'escalated' && allVerified && state.milestone.status !== 'ready_for_chief_review') {
      state.milestone.status = 'ready_for_chief_review';
      state.milestone.updatedAt = now;
      appendEvent(state, 'milestone_package_ready', 'local_architect', 'All tasks verified; awaiting Chief Architect review.', undefined, now);
      save(state);
    }
    return {
      milestoneId: state.milestone.milestoneId,
      issueNumber: state.milestone.issueNumber,
      status: state.milestone.status,
      totalTasks: state.taskOrder.length,
      tasksVerified: state.taskOrder.filter(id => state.tasks[id].status === 'verified').length,
      tasks: state.taskOrder.map(id => ({
        taskId: id,
        title: state.tasks[id].title,
        status: state.tasks[id].status,
        attempts: state.tasks[id].attemptCount,
        qaVerdict: state.tasks[id].qaVerdict,
        securityVerdict: state.tasks[id].securityVerdict
      })),
      backlogItems: state.backlogItems,
      eventsCount: state.events.length,
      requiresOwnerApprovalForPrivilegedMerge: true
    };
  });
}

/**
 * Recovers a milestone after an unexpected process crash while a task was 'claimed'.
 * Returns the interrupted task to 'pending' without losing verified tasks.
 *
 * @param {string} stateFile
 * @param {{ actorRole: string, now?: number }} opts
 */
export function recoverInterruptedClaim(stateFile, opts) {
  if (!opts || opts.actorRole !== 'local_architect') fail('Only local_architect may recover interrupted claims.');
  const now = opts.now ?? Date.now();
  return withOrchestratorLock(stateFile, (state, save) => {
    assertMilestoneMutable(state);
    const activeId = state.taskOrder.find(id => state.tasks[id].status === 'claimed');
    if (!activeId) return { recovered: false, taskId: null };
    const task = state.tasks[activeId];
    task.leaseToken = null;
    if (task.attemptCount >= task.maxAttempts) {
      task.status = 'escalated';
      state.milestone.status = 'escalated';
      appendEvent(state, 'milestone_escalated', 'local_architect', 'Interrupted task exhausted attempts.', activeId, now);
    } else {
      task.status = 'pending';
      appendEvent(state, 'claim_recovered_after_crash', 'local_architect', 'Returned interrupted claim to pending.', activeId, now);
    }
    task.updatedAt = now;
    state.milestone.updatedAt = now;
    save(state);
    return { recovered: true, taskId: activeId, status: task.status };
  });
}

/**
 * End-to-end sequential milestone coordinator with durable resume and revision-bound reviews.
 *
 * @param {string} stateFile
 * @param {{ milestoneId: string, issueNumber: number, title: string, tasks: Array<{ taskId: string, title: string, maxAttempts?: number }> }} spec
 * @param {{ developer: (task: any) => Promise<{ summary: string, evidence: string, commitSha?: string, diff?: string }>, qa: (task: any) => Promise<{ verdict: 'PASS' | 'FAIL', findings: string }>, security: (task: any) => Promise<{ verdict: 'PASS' | 'FAIL', findings: string, securityEscalation?: boolean }> }} handlers
 * @param {{ pauseAfterTasks?: number }} [runOpts]
 */
export async function runLocalMilestoneCoordination(stateFile, spec, handlers, runOpts = {}) {
  initializeMilestone(stateFile, spec);
  recoverInterruptedClaim(stateFile, { actorRole: 'local_architect' });

  let verifiedThisRun = 0;
  for (;;) {
    if (Number.isSafeInteger(runOpts.pauseAfterTasks) && verifiedThisRun >= runOpts.pauseAfterTasks) {
      return buildMilestoneEvidencePackage(stateFile);
    }
    const claim = claimNextTask(stateFile, {
      actorRole: 'local_architect',
      eventKey: 'claim-' + spec.milestoneId + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8)
    });
    if (!claim.claimed) break;

    const devResult = await handlers.developer({
      taskId: claim.taskId,
      attemptCount: claim.attemptCount,
      previousFeedback: claim.previousFeedback ?? null
    });
    completeTaskImplementation(stateFile, {
      actorRole: 'developer',
      taskId: claim.taskId,
      leaseToken: claim.leaseToken,
      commitSha: devResult.commitSha,
      summary: devResult.summary,
      evidence: devResult.evidence,
      eventKey: 'impl-' + claim.taskId + '-a' + claim.attemptCount
    });

    const qaResult = await handlers.qa({ taskId: claim.taskId, attemptCount: claim.attemptCount, ...devResult });
    const afterQa = submitReviewVerdict(stateFile, {
      actorRole: 'qa',
      taskId: claim.taskId,
      commitSha: devResult.commitSha,
      verdict: qaResult.verdict,
      findings: qaResult.findings,
      eventKey: 'qa-' + claim.taskId + '-a' + claim.attemptCount
    });
    if (afterQa.milestoneStatus === 'escalated') break;
    if (afterQa.status === 'pending') continue;

    const secResult = await handlers.security({ taskId: claim.taskId, attemptCount: claim.attemptCount, ...devResult });
    const afterSec = submitReviewVerdict(stateFile, {
      actorRole: 'security',
      taskId: claim.taskId,
      commitSha: devResult.commitSha,
      verdict: secResult.verdict,
      findings: secResult.findings,
      securityEscalation: secResult.securityEscalation,
      eventKey: 'sec-' + claim.taskId + '-a' + claim.attemptCount
    });
    if (afterSec.milestoneStatus === 'escalated') break;
    if (afterSec.status === 'verified') verifiedThisRun += 1;
  }

  return buildMilestoneEvidencePackage(stateFile);
}
