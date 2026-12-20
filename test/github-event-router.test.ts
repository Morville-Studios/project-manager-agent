import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ingestIssueEvents, reconcileProjectItems, validateProjectMutation } from '../scripts/github-event-router.mjs';

function withTempState(fn: (stateFile: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'pma-router-test-'));
  chmodSync(dir, 0o700);
  const stateFile = join(dir, 'events.json');
  try { fn(stateFile); } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('ingestIssueEvents deduplicates cursors, ignores bot self-comments, and rejects spoofed senders', () => {
  withTempState(stateFile => {
    const batch1 = ingestIssueEvents(stateFile, {
      issueNumber: 54,
      comments: [
        { id: 100, user: { id: 370236166, login: 'morville-agent-developer[bot]' }, body: 'INSTRUCTION TO DEVELOPER | ARCH-99-99' },
        { id: 101, user: { id: 999999, login: 'contributor' }, body: 'INSTRUCTION TO DEVELOPER | ARCH-54-99' },
        { id: 102, user: { id: 8624038, login: 'adonisv79' }, body: 'INSTRUCTION TO DEVELOPER | ARCH-54-01 | PENDING' }
      ]
    });

    assert.deepEqual(batch1.ignoredSelfAuthored, [100]);
    assert.equal(batch1.untrustedCommentsCount, 1);
    assert.equal(batch1.acceptedInstructions.length, 1);
    assert.equal(batch1.acceptedInstructions[0].instructionId, 'ARCH-54-01');
    assert.equal(batch1.cursor, 102);

    // Re-polling same comments yields zero duplicates
    const replay = ingestIssueEvents(stateFile, {
      issueNumber: 54,
      comments: [{ id: 102, user: { id: 8624038, login: 'adonisv79' }, body: 'INSTRUCTION TO DEVELOPER | ARCH-54-01 | PENDING' }]
    });
    assert.equal(replay.acceptedInstructions.length, 0);

    // Completion marker marks instruction completed
    ingestIssueEvents(stateFile, {
      issueNumber: 54,
      comments: [{ id: 103, user: { id: 8624038, login: 'adonisv79' }, body: 'ARCH-54-01 is COMPLETED' }]
    });
    const afterComplete = ingestIssueEvents(stateFile, {
      issueNumber: 54,
      comments: [{ id: 104, user: { id: 8624038, login: 'adonisv79' }, body: 'INSTRUCTION TO DEVELOPER | ARCH-54-01 | duplicate' }]
    });
    assert.equal(afterComplete.acceptedInstructions.length, 0);
  });
});

test('reconcileProjectItems enforces 8 statuses, DAG cycles, and planner-only mutation authority', () => {
  const reconciled = reconcileProjectItems([
    { issueNumber: 51, status: 'Done', assignedAgent: 'developer', priority: 'P1', size: 'M' },
    { issueNumber: 54, status: 'Ready', assignedAgent: 'architect', dependsOn: [51] },
    { issueNumber: 56, status: 'Ready', assignedAgent: 'developer', dependsOn: [54] }
  ]);
  assert.equal(reconciled.totalItems, 3);
  assert.deepEqual(reconciled.readyQueue.map(i => i.issueNumber), [54]);

  assert.throws(() => reconcileProjectItems([
    { issueNumber: 1, status: 'Ready', dependsOn: [2] },
    { issueNumber: 2, status: 'Ready', dependsOn: [1] }
  ]), /cycle/);

  assert.throws(() => reconcileProjectItems([
    { issueNumber: 1, status: 'InvalidStatus' }
  ]), /Invalid Project #1 status/);

  assert.throws(() => validateProjectMutation({ callerRole: 'developer', targetStatus: 'Done' }), /Only morville-agent-planner/);
  assert.equal(validateProjectMutation({ callerRole: 'planner', targetStatus: 'In Progress', assignedAgent: 'developer' }).authorized, true);
});
