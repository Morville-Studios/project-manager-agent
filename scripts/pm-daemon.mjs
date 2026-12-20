// Continuous durable Project Manager polling daemon (#54, #48, #39).
// Enforces a single-instance state lock, polls open/configured tickets, reconciles DAGs,
// runs isolated local AI cycles only on actionable pending/ready items, and tracks durable state.
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runBatchCoordinatedQueue } from './pm-coordinator.mjs';
import { loadOrSyncBoardAsync } from './project-board-client.mjs';
import { pollAndDispatchReadyQueue } from './temporal-dispatch.mjs';

export class DaemonError extends Error {}
function fail(reason) { throw new DaemonError(reason); }

function acquireDaemonLock(stateDir) {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  chmodSync(stateDir, 0o700);
  const lockFile = join(stateDir, 'daemon.lock');
  let fd;
  try {
    fd = openSync(lockFile, 'wx', 0o600);
  } catch {
    fail('Coordinator daemon lock already held in ' + stateDir);
  }
  writeFileSync(fd, String(process.pid), 'utf8');
  return () => {
    try { closeSync(fd); } catch { /* ignore */ }
    try { unlinkSync(lockFile); } catch { /* ignore */ }
  };
}

/**
 * Executes bounded polling cycles over a supplied queue loader or live read-only GitHub queue.
 */
export async function runCoordinatorDaemon({
  stateDir,
  repoDir = process.cwd(),
  maxCycles = 1,
  intervalMs = 5000,
  loadQueue,
  runOpts = {}
}) {
  if (!Number.isSafeInteger(maxCycles) || maxCycles < 1) fail('maxCycles must be a positive integer.');
  const resolvedState = resolve(stateDir);
  const release = acquireDaemonLock(resolvedState);
  const statusFile = join(resolvedState, 'daemon-status.json');
  const cycles = [];

  try {
    const queueLoader = loadQueue ?? (async () => {
      const board = await loadOrSyncBoardAsync(resolvedState, {
        repoDir,
        plannerApp: runOpts.plannerApp,
        allowTemporaryGhCli: runOpts.allowTemporaryGhCli,
        force: true
      });
      return {
        projectItems: Object.values(board.items),
        ticketsByIssue: {}
      };
    });

    for (let cycle = 1; cycle <= maxCycles; cycle++) {
      let snapshot;
      if (runOpts.temporalAddress && !loadQueue) {
        const polled = await pollAndDispatchReadyQueue({
          stateDir: resolvedState,
          repoDir,
          temporalAddress: runOpts.temporalAddress,
          plannerApp: runOpts.plannerApp,
          allowTemporaryGhCli: runOpts.allowTemporaryGhCli,
          waitForResult: runOpts.waitForResult ?? true
        });
        snapshot = {
          cycle,
          at: Date.now(),
          readyQueueCount: polled.readyCount,
          skippedUmbrella: polled.skippedUmbrella,
          executedIssues: polled.dispatched.map(d => d.issueNumber),
          skippedDuplicates: polled.skippedDuplicates.length,
          readyForReviewCount: polled.dispatched.filter(d => d.status === 'completed').length,
          escalatedCount: polled.dispatched.filter(d => d.status === 'escalated').length
        };
      } else {
        const { projectItems, ticketsByIssue } = await queueLoader(cycle);
        const batch = await runBatchCoordinatedQueue({
          ...runOpts,
          repoDir,
          stateDir: resolvedState,
          projectItems,
          ticketsByIssue
        });
        snapshot = {
          cycle,
          at: Date.now(),
          readyQueueCount: batch.plan.dispatchableReadyQueue.length,
          skippedUmbrella: batch.skippedUmbrellaIssues,
          executedIssues: batch.executedIssues,
          readyForReviewCount: batch.readyForReviewCount,
          escalatedCount: batch.escalatedCount
        };
      }
      cycles.push(snapshot);
      writeFileSync(statusFile, JSON.stringify({ running: cycle < maxCycles, lastCycle: snapshot, totalCycles: cycle }, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
      if (cycle < maxCycles && intervalMs > 0) {
        await new Promise(r => setTimeout(r, intervalMs));
      }
    }
    return { statusFile, cyclesCompleted: cycles.length, cycles };
  } finally {
    release();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const flag = (name, def = '') => {
    const idx = args.indexOf(name);
    return idx >= 0 && args[idx + 1] ? args[idx + 1] : def;
  };
  const once = args.includes('--once');
  const maxCycles = once ? 1 : Number(flag('--max-cycles', '1'));
  const intervalMs = Number(flag('--interval-ms', '10000'));
  const stateDir = flag('--state-dir', join(homedir(), '.local', 'state', 'project-manager-agent'));
  const queueFile = flag('--queue-file');
  const loadQueue = queueFile && existsSync(resolve(queueFile))
    ? async () => JSON.parse(readFileSync(resolve(queueFile), 'utf8'))
    : undefined;

  const out = await runCoordinatorDaemon({ stateDir, maxCycles, intervalMs, loadQueue });
  console.log(JSON.stringify(out, null, 2));
}
