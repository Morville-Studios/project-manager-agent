import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildMilestoneEvidencePackage,
  claimNextTask,
  completeTaskImplementation,
  initializeMilestone,
  recordBacklogItem,
  recoverInterruptedClaim,
  runLocalMilestoneCoordination,
  submitReviewVerdict
} from '../scripts/local-orchestrator.mjs';
import { runOrchestratorDemo } from '../scripts/orchestrator-demo.mjs';

function withTempDir(fn: (dir: string, stateFile: string) => Promise<void> | void) {
  const dir = mkdtempSync(join(tmpdir(), 'pma-orch-test-'));
  chmodSync(dir, 0o700);
  const stateFile = join(dir, 'milestone.json');
  return Promise.resolve(fn(dir, stateFile)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

test('runLocalMilestoneCoordination executes sequential tasks with corrective QA iteration and produces evidence package', async () => {
  await withTempDir(async (_dir, stateFile) => {
    const pkg = await runLocalMilestoneCoordination(stateFile, {
      milestoneId: 'm-54',
      issueNumber: 54,
      title: 'Milestone 54',
      tasks: [
        { taskId: 't1', title: 'Task 1', maxAttempts: 2 },
        { taskId: 't2', title: 'Task 2', maxAttempts: 2 }
      ]
    }, {
      developer: async ({ taskId, attemptCount }) => ({ summary: `${taskId} a${attemptCount}`, evidence: 'tests ok' }),
      qa: async ({ taskId, attemptCount }) => taskId === 't1' && attemptCount === 1
        ? { verdict: 'FAIL', findings: 'Need extra check' }
        : { verdict: 'PASS', findings: 'QA ok' },
      security: async () => ({ verdict: 'PASS', findings: 'Sec ok' })
    });

    assert.equal(pkg.status, 'ready_for_chief_review');
    assert.equal(pkg.tasksVerified, 2);
    assert.equal(pkg.tasks[0].attempts, 2);
    assert.equal(pkg.tasks[1].attempts, 1);
    assert.equal(pkg.requiresOwnerApprovalForPrivilegedMerge, true);
  });
});

test('orchestrator enforces sequential claims, fencing leaseToken, role separation, idempotency, and secret redaction', async () => {
  await withTempDir((dir, stateFile) => {
    const spec = {
      milestoneId: 'm-sec',
      issueNumber: 54,
      title: 'Security checks',
      tasks: [{ taskId: 't1', title: 'Task 1' }, { taskId: 't2', title: 'Task 2' }]
    };
    const init1 = initializeMilestone(stateFile, spec);
    assert.equal(init1.initialized, true);
    const init2 = initializeMilestone(stateFile, spec);
    assert.equal(init2.replayed, true);

    // Unprotected dir rejected
    chmodSync(dir, 0o777);
    assert.throws(() => claimNextTask(stateFile, { actorRole: 'local_architect', eventKey: 'c1' }), /not group\/world-writable/);
    chmodSync(dir, 0o700);

    // Role separation: developer cannot claim
    assert.throws(() => claimNextTask(stateFile, { actorRole: 'developer', eventKey: 'c1' }), /Only local_architect/);

    const c1 = claimNextTask(stateFile, { actorRole: 'local_architect', eventKey: 'c1' });
    assert.equal(c1.taskId, 't1');
    // Idempotent replay returns same leaseToken
    assert.deepEqual(claimNextTask(stateFile, { actorRole: 'local_architect', eventKey: 'c1' }), c1);
    // Sequential enforcement: cannot claim t2 while t1 is claimed
    assert.throws(() => claimNextTask(stateFile, { actorRole: 'local_architect', eventKey: 'c2' }), /already claimed/);

    // Wrong leaseToken rejected
    assert.throws(() => completeTaskImplementation(stateFile, {
      actorRole: 'developer', taskId: 't1', leaseToken: 'wrong-lease', summary: 'x', evidence: 'ok', eventKey: 'i1'
    }), /fencing leaseToken/);

    completeTaskImplementation(stateFile, {
      actorRole: 'developer', taskId: 't1', leaseToken: c1.leaseToken,
      summary: 'done', evidence: 'Leak ghs_SECRET_TOKEN_123456', eventKey: 'i1'
    });

    // Role separation: developer cannot submit QA verdict
    assert.throws(() => submitReviewVerdict(stateFile, {
      actorRole: 'developer' as any, taskId: 't1', verdict: 'PASS', findings: 'self', eventKey: 'r1'
    }), /independent qa or security/);

    const raw = JSON.parse(readFileSync(stateFile, 'utf8'));
    assert.ok(!JSON.stringify(raw).includes('ghs_SECRET_TOKEN_123456'));
    assert.ok(JSON.stringify(raw).includes('[REDACTED]'));
  });
});

test('retry exhaustion and critical security findings escalate and halt milestone', async () => {
  await withTempDir(async (_dir, stateFile) => {
    const pkg = await runLocalMilestoneCoordination(stateFile, {
      milestoneId: 'm-esc',
      issueNumber: 54,
      title: 'Escalation test',
      tasks: [{ taskId: 't1', title: 'Task 1', maxAttempts: 1 }, { taskId: 't2', title: 'Task 2', maxAttempts: 2 }]
    }, {
      developer: async () => ({ summary: 'x', evidence: 'ok' }),
      qa: async () => ({ verdict: 'PASS', findings: 'ok' }),
      security: async () => ({ verdict: 'FAIL', findings: 'Boundary violation', securityEscalation: true })
    });

    assert.equal(pkg.status, 'escalated');
    assert.equal(pkg.tasks[0].status, 'escalated');
    assert.equal(pkg.tasks[1].status, 'pending');
    assert.throws(() => claimNextTask(stateFile, { actorRole: 'local_architect', eventKey: 'c-after' }), /escalated/);
    assert.throws(() => recordBacklogItem(stateFile, {
      actorRole: 'local_architect', title: 'b', category: 'deferred', eventKey: 'b1'
    }), /escalated/);
    assert.equal(buildMilestoneEvidencePackage(stateFile).status, 'escalated');
  });
});

test('orchestrate:demo runs end-to-end local coordination with dummy communication', async () => {
  const pkg = await runOrchestratorDemo();
  assert.equal(pkg.status, 'ready_for_chief_review');
  assert.equal(pkg.tasksVerified, 3);
  assert.equal(pkg.tasks[1].attempts, 2);
});

test('orchestrator rejects stale commitSha reviews and supports crash recovery + pause/resume', async () => {
  await withTempDir(async (_dir, stateFile) => {
    const spec = {
      milestoneId: 'm-resume',
      issueNumber: 54,
      title: 'Pause/resume and revision binding',
      tasks: [{ taskId: 't1', title: 'Task 1', maxAttempts: 2 }, { taskId: 't2', title: 'Task 2', maxAttempts: 2 }]
    };

    // Pause after 1 verified task
    let calls = 0;
    const partial = await runLocalMilestoneCoordination(stateFile, spec, {
      developer: async ({ taskId }) => { calls++; return { summary: taskId, evidence: 'ok', commitSha: 'sha-' + taskId }; },
      qa: async () => ({ verdict: 'PASS', findings: 'ok' }),
      security: async () => ({ verdict: 'PASS', findings: 'ok' })
    }, { pauseAfterTasks: 1 });
    assert.equal(partial.tasksVerified, 1);
    assert.equal(calls, 1);

    // Simulate crash during t2 claim, verify stale commitSha review rejection, then resume
    const c2 = claimNextTask(stateFile, { actorRole: 'local_architect', eventKey: 'c-crash' });
    assert.equal(c2.taskId, 't2');
    const rec = recoverInterruptedClaim(stateFile, { actorRole: 'local_architect' });
    assert.equal(rec.recovered, true);
    assert.equal(rec.status, 'pending');

    // Resume completes only t2 without re-running t1
    const resumed = await runLocalMilestoneCoordination(stateFile, spec, {
      developer: async ({ taskId }) => { calls++; return { summary: taskId, evidence: 'ok', commitSha: 'sha-' + taskId }; },
      qa: async () => ({ verdict: 'PASS', findings: 'ok' }),
      security: async () => ({ verdict: 'PASS', findings: 'ok' })
    });
    assert.equal(resumed.status, 'ready_for_chief_review');
    assert.equal(resumed.tasksVerified, 2);
    assert.equal(calls, 2);
  });

  await withTempDir((_dir, stateFile) => {
    initializeMilestone(stateFile, { milestoneId: 'm-rev', issueNumber: 54, title: 'Rev', tasks: [{ taskId: 't1', title: 'T1' }] });
    const c = claimNextTask(stateFile, { actorRole: 'local_architect', eventKey: 'c-rev' });
    completeTaskImplementation(stateFile, {
      actorRole: 'developer', taskId: 't1', leaseToken: c.leaseToken, commitSha: 'commit-new', summary: 'x', evidence: 'ok', eventKey: 'i-rev'
    });
    assert.throws(() => submitReviewVerdict(stateFile, {
      actorRole: 'qa', taskId: 't1', commitSha: 'commit-old', verdict: 'PASS', findings: 'stale', eventKey: 'q-rev'
    }), /Stale or mismatched review commitSha/);
  });
});
