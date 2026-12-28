// Real Temporal SDK worker, client dispatcher, durable Ready-card deduplication, and continuous poller (#54).
import { Client, Connection, WorkflowExecutionAlreadyStartedError, WorkflowIdReusePolicy } from '@temporalio/client';
import { NativeConnection, Worker } from '@temporalio/worker';
import { chmodSync, lstatSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDispatchableDevelopmentIssue } from './github-event-router.mjs';
import { loadOrSyncBoardAsync } from './project-board-client.mjs';
import { createTemporalActivities } from './temporal-activities.mjs';

export class TemporalDispatchError extends Error {}
function deny(reason) { throw new TemporalDispatchError(reason); }

const workflowsPath = fileURLToPath(new URL('./temporal-workflows.mjs', import.meta.url));

function openDispatchDb(dbPath) {
  const dir = dirname(dbPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const info = lstatSync(dir);
  if (!info.isDirectory() || (info.mode & 0o022) !== 0)
    deny('Dispatch database directory must be non-symlink and private.');

  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS ready_dispatches (
      dedup_key TEXT PRIMARY KEY,
      issue_number INTEGER NOT NULL,
      revision_key TEXT NOT NULL,
      workflow_id TEXT NOT NULL,
      run_id TEXT,
      status TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      result_json TEXT,
      error TEXT
    );
  `);
  try { chmodSync(dbPath, 0o600); } catch { /* ignore */ }
  return db;
}

/**
 * Atomically claims a Ready-card dispatch slot in durable SQLite WAL storage.
 * Prevents duplicate Temporal workflows across polls, restarts, and umbrella issues #54/#56.
 */
export function claimReadyDispatch(dbPath, { issueNumber, revisionKey = 'v1', workflowId, now = Date.now(), allowUmbrellaManual = false }) {
  if (!Number.isSafeInteger(issueNumber) || issueNumber <= 0) deny('Valid issueNumber is required.');
  if (!isDispatchableDevelopmentIssue(issueNumber) && !allowUmbrellaManual) {
    return { claimed: false, reason: 'umbrella_or_subordinate_milestone_excluded', issueNumber };
  }
  const dedupKey = `issue-${issueNumber}:${String(revisionKey)}`;
  const wfId = workflowId ?? `coord-ready-${issueNumber}-${String(revisionKey).replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 32)}`;
  const db = openDispatchDb(dbPath);
  try {
    db.exec('BEGIN IMMEDIATE');
    const existing = db.prepare(`SELECT dedup_key, workflow_id, status FROM ready_dispatches WHERE dedup_key = ?`).get(dedupKey);
    if (existing && (existing.status === 'dispatched' || existing.status === 'completed' || existing.status === 'escalated')) {
      db.exec('COMMIT');
      return { claimed: false, reason: 'duplicate_dispatch', dedupKey, existingWorkflowId: existing.workflow_id, status: existing.status };
    }
    const activeForIssue = db.prepare(`SELECT dedup_key, workflow_id FROM ready_dispatches WHERE issue_number = ? AND status = 'dispatched'`).get(issueNumber);
    if (activeForIssue) {
      db.exec('COMMIT');
      return { claimed: false, reason: 'already_running_for_issue', dedupKey: activeForIssue.dedup_key, existingWorkflowId: activeForIssue.workflow_id };
    }

    db.prepare(`
      INSERT INTO ready_dispatches (dedup_key, issue_number, revision_key, workflow_id, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'dispatched', ?, ?)
      ON CONFLICT(dedup_key) DO UPDATE SET workflow_id = excluded.workflow_id, status = 'dispatched', updated_at = excluded.updated_at, error = NULL
    `).run(dedupKey, issueNumber, String(revisionKey), wfId, now, now);
    db.exec('COMMIT');
    return { claimed: true, dedupKey, workflowId: wfId, issueNumber };
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  } finally {
    db.close();
  }
}

export function updateDispatchRecord(dbPath, dedupKey, { status, runId, result, error, now = Date.now() }) {
  const db = openDispatchDb(dbPath);
  try {
    db.prepare(`
      UPDATE ready_dispatches
      SET status = ?, run_id = COALESCE(?, run_id), result_json = ?, error = ?, updated_at = ?
      WHERE dedup_key = ?
    `).run(status, runId ?? null, result ? JSON.stringify(result) : null, error ?? null, now, dedupKey);
  } finally {
    db.close();
  }
}

export function listDispatchRecords(dbPath, limit = 50) {
  const db = openDispatchDb(dbPath);
  try {
    return db.prepare(`SELECT dedup_key AS dedupKey, issue_number AS issueNumber, revision_key AS revisionKey, workflow_id AS workflowId, run_id AS runId, status, created_at AS createdAt, updated_at AS updatedAt, result_json AS resultJson, error FROM ready_dispatches ORDER BY updated_at DESC LIMIT ?`).all(limit).map(r => ({
      ...r,
      result: r.resultJson ? JSON.parse(r.resultJson) : null
    }));
  } finally {
    db.close();
  }
}

/**
 * Starts a real Temporal SDK Worker polling `taskQueue` on `temporalAddress`.
 */
export async function createTemporalSdkWorker({
  temporalAddress = '127.0.0.1:7233',
  namespace = 'default',
  taskQueue = 'pma-coord',
  activityDefaults = {}
} = {}) {
  const connection = await NativeConnection.connect({ address: temporalAddress });
  const activities = createTemporalActivities(activityDefaults);
  const worker = await Worker.create({
    connection,
    namespace,
    taskQueue,
    workflowsPath,
    activities
  });
  return {
    worker,
    connection,
    runPromise: worker.run(),
    async shutdown() {
      try { worker.shutdown(); } catch { /* ignore */ }
      try { await this.runPromise; } catch { /* ignore */ }
      try { await connection.close(); } catch { /* ignore */ }
    }
  };
}

/**
 * Dispatches a single Ready ticket as a durable Temporal Workflow execution with dedup protection.
 */
export async function dispatchIssueViaTemporal({
  temporalAddress = '127.0.0.1:7233',
  namespace = 'default',
  taskQueue = 'pma-coord',
  dbPath,
  stateDir,
  repoDir,
  issueNumber,
  revisionKey = 'v1',
  waitForResult = false,
  allowUmbrellaManual = false,
  workflowInput = {}
}) {
  const claim = claimReadyDispatch(dbPath, { issueNumber, revisionKey, allowUmbrellaManual });
  if (!claim.claimed) return claim;

  const conn = await Connection.connect({ address: temporalAddress });
  try {
    const client = new Client({ connection: conn, namespace });
    let handle;
    let recovered = false;
    try {
      handle = await client.workflow.start('coordinatedIssueWorkflow', {
        taskQueue,
        workflowId: claim.workflowId,
        workflowIdReusePolicy: WorkflowIdReusePolicy.ALLOW_DUPLICATE_FAILED_ONLY,
        args: [{ issueNumber, stateDir, repoDir, allowUmbrellaManual, dedupKey: claim.dedupKey, dispatchDbPath: dbPath, ...workflowInput }]
      });
    } catch (err) {
      if (err instanceof WorkflowExecutionAlreadyStartedError || err?.name === 'WorkflowExecutionAlreadyStartedError') {
        handle = client.workflow.getHandle(claim.workflowId);
        recovered = true;
      } else {
        throw err;
      }
    }
    const desc = recovered ? await handle.describe() : null;
    const runId = recovered ? (desc?.runId ?? null) : handle.firstExecutionRunId;
    updateDispatchRecord(dbPath, claim.dedupKey, { status: 'dispatched', runId });

    if (!waitForResult) {
      return {
        claimed: true,
        dispatched: true,
        recovered,
        dedupKey: claim.dedupKey,
        workflowId: claim.workflowId,
        runId
      };
    }

    const result = await handle.result();
    const finalStatus = result?.status === 'ready_for_chief_review' ? 'completed' : 'escalated';
    updateDispatchRecord(dbPath, claim.dedupKey, { status: finalStatus, runId, result });
    return {
      claimed: true,
      dispatched: true,
      recovered,
      dedupKey: claim.dedupKey,
      workflowId: claim.workflowId,
      runId,
      status: finalStatus,
      result
    };
  } catch (err) {
    updateDispatchRecord(dbPath, claim.dedupKey, { status: 'failed', error: err?.message ?? 'Temporal dispatch failed' });
    throw err;
  } finally {
    await conn.close();
  }
}

/**
 * Polls Project #1 Ready queue (via Planner App or configured board mode), filters out #54/#56,
 * deduplicates against SQLite WAL, and schedules real Temporal workflows for new Ready cards.
 */
export async function pollAndDispatchReadyQueue({
  stateDir,
  repoDir = process.cwd(),
  dbPath = join(stateDir, 'temporal-dispatch.sqlite'),
  temporalAddress = '127.0.0.1:7233',
  namespace = 'default',
  taskQueue = 'pma-coord',
  waitForResult = false,
  plannerApp,
  allowTemporaryGhCli = false,
  skipGitHub = false,
  issueFetcher,
  owner,
  org,
  ownerType,
  projectNumber,
  repo,
  connectionId
} = {}) {
  const board = await loadOrSyncBoardAsync(stateDir, {
    repoDir,
    plannerApp,
    allowTemporaryGhCli,
    skipGitHub,
    issueFetcher,
    owner,
    org,
    ownerType,
    projectNumber,
    repo,
    force: true
  });

  const totalItems = Object.keys(board.items ?? {}).length;
  const ready = board.reconciled.dispatchableReadyQueue;
  const skippedUmbrella = board.reconciled.excludedUmbrellaIssues;
  const dispatched = [];
  const skippedDuplicates = [];

  for (const item of ready) {
    const prefix = connectionId ? `${connectionId}-` : '';
    const rev = `${prefix}epoch-${item.dispatchEpoch ?? 1}`;
    const res = await dispatchIssueViaTemporal({
      temporalAddress,
      namespace,
      taskQueue,
      dbPath,
      stateDir,
      repoDir,
      issueNumber: item.issueNumber,
      revisionKey: rev,
      waitForResult,
      workflowInput: {
        repoSlug: repo,
        owner: owner ?? org,
        ownerType
      }
    });
    if (res.claimed) dispatched.push(res);
    else skippedDuplicates.push(res);
  }

  return {
    boardMode: board.mode,
    authSource: board.authSource,
    githubSyncNote: board.githubSyncNote,
    totalItems,
    readyCount: ready.length,
    skippedUmbrella,
    dispatched,
    skippedDuplicates
  };
}

/**
 * Executes a bounded SEC-002-authorized pilot or resumable batch reconciliation via Temporal SDK Workflow.
 */
export async function dispatchReconciliationBatchViaTemporal({
  temporalAddress = '127.0.0.1:7233',
  namespace = 'default',
  taskQueue = 'pma-coord',
  batchId = 'pilot-batch-1',
  cards,
  sec002AuthId,
  sec002Action,
  commentOnAll = true,
  dryRun = false,
  workflowId
} = {}) {
  const wfId = workflowId ?? `reconcile-${String(batchId).replace(/[^A-Za-z0-9_-]/g, '-')}-${Date.now().toString(36)}`;
  const conn = await Connection.connect({ address: temporalAddress });
  try {
    const client = new Client({ connection: conn, namespace });
    const handle = await client.workflow.start('boardReconciliationWorkflow', {
      taskQueue,
      workflowId: wfId,
      workflowIdReusePolicy: WorkflowIdReusePolicy.ALLOW_DUPLICATE_FAILED_ONLY,
      args: [{ batchId, cards, sec002AuthId, sec002Action, commentOnAll, dryRun }]
    });
    const result = await handle.result();
    return { workflowId: wfId, runId: handle.firstExecutionRunId, ...result };
  } finally {
    await conn.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const flag = (name, def = '') => {
    const i = args.indexOf(name);
    return i >= 0 && args[i + 1] ? args[i + 1] : def;
  };
  const cmd = args[0] ?? 'status';
  const stateDir = resolve(flag('--state-dir', join(process.env.HOME ?? '/tmp', '.local', 'state', 'project-manager-agent')));
  const dbPath = join(stateDir, 'temporal-dispatch.sqlite');

  if (cmd === 'worker') {
    const workerHandle = await createTemporalSdkWorker({
      temporalAddress: flag('--temporal-address', '127.0.0.1:7233'),
      taskQueue: flag('--task-queue', 'pma-coord'),
      activityDefaults: { stateDir, repoDir: process.cwd(), allowTemporaryGhCli: args.includes('--allow-temp-gh') }
    });
    console.log('Temporal SDK Worker polling taskQueue=pma-coord on 127.0.0.1:7233');
    await workerHandle.runPromise;
  } else if (cmd === 'poll-once') {
    const res = await pollAndDispatchReadyQueue({
      stateDir,
      repoDir: process.cwd(),
      dbPath,
      allowTemporaryGhCli: args.includes('--allow-temp-gh'),
      waitForResult: args.includes('--wait')
    });
    console.log(JSON.stringify(res, null, 2));
  } else if (cmd === 'dispatches') {
    console.log(JSON.stringify({ dispatches: listDispatchRecords(dbPath) }, null, 2));
  } else {
    deny('Usage: node scripts/temporal-dispatch.mjs <worker|poll-once|dispatches>');
  }
}
