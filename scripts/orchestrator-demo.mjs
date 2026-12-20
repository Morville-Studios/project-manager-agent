// End-to-end local architect-led coordination demonstration (issue #54, GOV-009).
// Uses dummy state and mock broker communication only; no network, real credentials, or paid services.
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recordBacklogItem, runLocalMilestoneCoordination } from './local-orchestrator.mjs';
import { runDeveloperCommCli } from './developer-comm-cli.mjs';

export async function runOrchestratorDemo() {
  const dir = mkdtempSync(join(tmpdir(), 'pma-orch-demo-'));
  chmodSync(dir, 0o700);
  const stateFile = join(dir, 'milestone-54.json');
  try {
    const evidence = await runLocalMilestoneCoordination(stateFile, {
      milestoneId: 'milestone-54-demo',
      issueNumber: 54,
      title: 'Local architect-led orchestration MVP',
      tasks: [
        { taskId: 'decompose-scope', title: 'Decompose milestone #54 tasks', maxAttempts: 2 },
        { taskId: 'implement-core', title: 'Implement durable sequential coordinator', maxAttempts: 2 },
        { taskId: 'verify-comm-dummy', title: 'Verify dummy assigned-ticket communication', maxAttempts: 2 }
      ]
    }, {
      developer: async ({ taskId, attemptCount }) => {
        if (taskId === 'verify-comm-dummy') {
          const comm = await runDeveloperCommCli(['--dummy', '--action', 'report', '--kind', 'ack', '--state-dir', dir]);
          return {
            summary: 'Executed dummy broker ack (' + comm.instructionId + ').',
            evidence: 'dummy-comm tokenRevoked=' + comm.tokenRevoked + ' attempt=' + attemptCount
          };
        }
        return {
          summary: 'Completed ' + taskId + ' on attempt ' + attemptCount,
          evidence: 'local-unit-check PASS attempt=' + attemptCount
        };
      },
      qa: async ({ taskId, attemptCount }) => {
        // Demonstrate local corrective iteration on attempt 1 of implement-core
        if (taskId === 'implement-core' && attemptCount === 1) {
          return { verdict: 'FAIL', findings: 'Missing negative fencing test; iterate locally.' };
        }
        return { verdict: 'PASS', findings: 'Functional acceptance criteria verified.' };
      },
      security: async () => ({
        verdict: 'PASS',
        findings: 'No raw secrets, no main push, no paid fallback, SEC-002/SEC-003 preserved.'
      })
    });

    recordBacklogItem(stateFile, {
      actorRole: 'local_architect',
      title: 'Wire Temporal Server worker/activity host in follow-up milestone',
      category: 'deferred',
      eventKey: 'backlog-temporal-worker'
    });

    return evidence;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.url === new URL(process.argv[1], 'file://').href || process.argv[1]?.endsWith('orchestrator-demo.mjs')) {
  runOrchestratorDemo()
    .then(pkg => {
      console.log('PASS: Local architect-led orchestration MVP demonstration complete.');
      console.log(JSON.stringify(pkg, null, 2));
    })
    .catch(err => {
      console.error('Orchestrator demo stopped:', err?.message ?? 'Unknown error');
      process.exitCode = 1;
    });
}
