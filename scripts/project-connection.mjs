// Configurable GitHub Project V2 connector, protected SQLite registry, and Temporal Sync Manager.
// Allows connecting any GitHub Org or User Project (by URL or owner/number) + target repository,
// persists configuration in Temporal via `projectConnectionWorkflow`, and orchestrates tasks from GitHub.
import { Client, Connection, WorkflowExecutionAlreadyStartedError, WorkflowIdReusePolicy } from '@temporalio/client';
import { chmodSync, existsSync, lstatSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fetchGitHubOpenIssues, loadOrSyncBoardAsync, probeGitHubProject1 } from './project-board-client.mjs';

export class ProjectConnectionError extends Error {}
function fail(reason) { throw new ProjectConnectionError(reason); }

const projectUrlRe = /^https?:\/\/github\.com\/(orgs|users)\/([A-Za-z0-9_.-]{1,100})\/projects\/([1-9]\d*)(?:\/.*)?$/i;
const slugRe = /^[A-Za-z0-9_.-]{1,100}$/;
const repoSlugRe = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;

/**
 * Parses and validates a GitHub Project URL or structured fields + target repo and local git checkout.
 */
export function parseGitHubProjectInput(input = {}, defaultRepoDir = process.cwd()) {
  let ownerType = input.ownerType ? String(input.ownerType).toLowerCase() : '';
  let owner = input.owner ? String(input.owner).trim() : '';
  let projectNumber = input.projectNumber !== undefined && input.projectNumber !== ''
    ? Number(input.projectNumber)
    : 0;

  const rawUrl = String(input.projectUrl ?? '').trim();
  if (rawUrl) {
    const m = rawUrl.match(projectUrlRe);
    if (!m) {
      fail('Invalid GitHub Project URL. Expected https://github.com/orgs/<org>/projects/<N> or https://github.com/users/<user>/projects/<N>.');
    }
    ownerType = m[1].toLowerCase() === 'users' ? 'user' : 'org';
    owner = m[2];
    projectNumber = Number(m[3]);
  }

  if (ownerType !== 'org' && ownerType !== 'user') ownerType = 'org';
  if (!slugRe.test(owner)) fail('Valid GitHub organization or user name is required.');
  if (!Number.isSafeInteger(projectNumber) || projectNumber <= 0) fail('Valid positive GitHub Project number is required.');

  const repo = String(input.repo ?? `${owner}/project-manager-agent`).trim();
  if (!repoSlugRe.test(repo)) fail('Valid GitHub target repository (<owner>/<repo>) is required.');

  const localRepoDir = resolve(String(input.localRepoDir || defaultRepoDir));
  if (!existsSync(localRepoDir)) fail(`Local repository path does not exist: ${localRepoDir}`);
  const repoStat = lstatSync(localRepoDir);
  if (!repoStat.isDirectory() || repoStat.isSymbolicLink()) fail('localRepoDir must be a real directory (non-symlink).');
  const uid = process.getuid ? process.getuid() : null;
  if (uid !== null && repoStat.uid !== uid && repoStat.uid !== 0) {
    fail('localRepoDir ownership is not trusted for current user.');
  }
  if (!existsSync(join(localRepoDir, '.git'))) {
    fail(`localRepoDir is not a git repository (.git missing): ${localRepoDir}`);
  }

  const pollSecRaw = input.pollIntervalSeconds !== undefined
    ? Number(input.pollIntervalSeconds)
    : (input.pollIntervalMs !== undefined ? Math.round(Number(input.pollIntervalMs) / 1000) : 20);
  const pollIntervalSeconds = Math.min(3600, Math.max(5, Number.isFinite(pollSecRaw) ? Math.round(pollSecRaw) : 20));
  const pollIntervalMs = pollIntervalSeconds * 1000;
  const autoDispatchReady = input.autoDispatchReady !== false;

  const safeSlug = `${ownerType}-${owner.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${projectNumber}`;
  const connectionId = `conn-${safeSlug}`;
  const temporalWorkflowId = `pma-project-conn-${safeSlug}`;
  const projectUrl = `https://github.com/${ownerType === 'user' ? 'users' : 'orgs'}/${owner}/projects/${projectNumber}`;

  return {
    connectionId,
    temporalWorkflowId,
    projectUrl,
    ownerType,
    owner,
    projectNumber,
    repo,
    localRepoDir,
    pollIntervalMs,
    pollIntervalSeconds,
    autoDispatchReady
  };
}

function openConnectionsDb(dbPath) {
  const dir = dirname(dbPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const info = lstatSync(dir);
  if (!info.isDirectory() || (info.mode & 0o022) !== 0) {
    fail('Connections database directory must be private (0700).');
  }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS project_connections (
      connection_id TEXT PRIMARY KEY,
      temporal_workflow_id TEXT NOT NULL,
      project_url TEXT NOT NULL,
      owner_type TEXT NOT NULL,
      owner TEXT NOT NULL,
      project_number INTEGER NOT NULL,
      repo TEXT NOT NULL,
      local_repo_dir TEXT NOT NULL,
      poll_interval_ms INTEGER NOT NULL,
      auto_dispatch_ready INTEGER NOT NULL DEFAULT 1,
      is_active INTEGER NOT NULL DEFAULT 0,
      paused INTEGER NOT NULL DEFAULT 0,
      last_sync_mode TEXT,
      last_sync_note TEXT,
      last_item_count INTEGER DEFAULT 0,
      last_synced_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
  try { chmodSync(dbPath, 0o600); } catch { /* ignore */ }
  return db;
}

function rowToConnection(r) {
  if (!r) return null;
  return {
    connectionId: r.connection_id,
    temporalWorkflowId: r.temporal_workflow_id,
    projectUrl: r.project_url,
    ownerType: r.owner_type,
    owner: r.owner,
    projectNumber: r.project_number,
    repo: r.repo,
    localRepoDir: r.local_repo_dir,
    pollIntervalMs: r.poll_interval_ms,
    pollIntervalSeconds: Math.round(r.poll_interval_ms / 1000),
    autoDispatchReady: Boolean(r.auto_dispatch_ready),
    isActive: Boolean(r.is_active),
    paused: Boolean(r.paused),
    lastSyncMode: r.last_sync_mode ?? null,
    lastSyncNote: r.last_sync_note ?? null,
    lastItemCount: r.last_item_count ?? 0,
    lastSyncedAt: r.last_synced_at ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at
  };
}

/**
 * Resolves the board state directory for a specific connection (keeps default connection in root stateDir for compatibility).
 */
export function resolveConnectionBoardDir(rootStateDir, connection) {
  if (!connection || (connection.owner === 'Morville-Studios' && connection.projectNumber === 1 && connection.repo === 'Morville-Studios/project-manager-agent')) {
    return resolve(rootStateDir);
  }
  const sub = join(resolve(rootStateDir), 'connections', connection.connectionId);
  mkdirSync(sub, { recursive: true, mode: 0o700 });
  chmodSync(sub, 0o700);
  return sub;
}

export function ensureDefaultProjectConnection(dbPath, defaultRepoDir = process.cwd()) {
  const existing = listProjectConnections(dbPath);
  if (existing.length > 0) {
    return existing.find(c => c.isActive) ?? existing[0];
  }
  return upsertProjectConnection(dbPath, {
    projectUrl: 'https://github.com/orgs/Morville-Studios/projects/1',
    repo: 'Morville-Studios/project-manager-agent',
    localRepoDir: defaultRepoDir,
    pollIntervalSeconds: 15,
    autoDispatchReady: true,
    setActive: true
  }, defaultRepoDir);
}

export function upsertProjectConnection(dbPath, rawInput, defaultRepoDir = process.cwd(), now = Date.now()) {
  const parsed = parseGitHubProjectInput(rawInput, defaultRepoDir);
  const setActive = rawInput.setActive !== false;
  const db = openConnectionsDb(dbPath);
  try {
    db.exec('BEGIN IMMEDIATE');
    if (setActive) {
      db.prepare(`UPDATE project_connections SET is_active = 0`).run();
    }
    db.prepare(`
      INSERT INTO project_connections (
        connection_id, temporal_workflow_id, project_url, owner_type, owner, project_number,
        repo, local_repo_dir, poll_interval_ms, auto_dispatch_ready, is_active, paused, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
      ON CONFLICT(connection_id) DO UPDATE SET
        project_url = excluded.project_url,
        repo = excluded.repo,
        local_repo_dir = excluded.local_repo_dir,
        poll_interval_ms = excluded.poll_interval_ms,
        auto_dispatch_ready = excluded.auto_dispatch_ready,
        is_active = CASE WHEN ? = 1 THEN 1 ELSE project_connections.is_active END,
        paused = 0,
        updated_at = excluded.updated_at
    `).run(
      parsed.connectionId,
      parsed.temporalWorkflowId,
      parsed.projectUrl,
      parsed.ownerType,
      parsed.owner,
      parsed.projectNumber,
      parsed.repo,
      parsed.localRepoDir,
      parsed.pollIntervalMs,
      parsed.autoDispatchReady ? 1 : 0,
      setActive ? 1 : 0,
      now,
      now,
      setActive ? 1 : 0
    );
    const saved = db.prepare(`SELECT * FROM project_connections WHERE connection_id = ?`).get(parsed.connectionId);
    db.exec('COMMIT');
    return rowToConnection(saved);
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  } finally {
    db.close();
  }
}

export function setActiveProjectConnection(dbPath, connectionId, now = Date.now()) {
  const db = openConnectionsDb(dbPath);
  try {
    db.exec('BEGIN IMMEDIATE');
    const target = db.prepare(`SELECT * FROM project_connections WHERE connection_id = ?`).get(connectionId);
    if (!target) fail(`Unknown connectionId: ${connectionId}`);
    db.prepare(`UPDATE project_connections SET is_active = CASE WHEN connection_id = ? THEN 1 ELSE 0 END, updated_at = ?`).run(connectionId, now);
    const updated = db.prepare(`SELECT * FROM project_connections WHERE connection_id = ?`).get(connectionId);
    db.exec('COMMIT');
    return rowToConnection(updated);
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  } finally {
    db.close();
  }
}

export function setConnectionPausedState(dbPath, connectionId, paused, now = Date.now()) {
  const db = openConnectionsDb(dbPath);
  try {
    db.prepare(`UPDATE project_connections SET paused = ?, updated_at = ? WHERE connection_id = ?`).run(paused ? 1 : 0, now, connectionId);
    return rowToConnection(db.prepare(`SELECT * FROM project_connections WHERE connection_id = ?`).get(connectionId));
  } finally {
    db.close();
  }
}

export function recordConnectionSyncReceipt(dbPath, connectionId, { mode, note, itemCount, now = Date.now() }) {
  const db = openConnectionsDb(dbPath);
  try {
    db.prepare(`
      UPDATE project_connections
      SET last_sync_mode = ?, last_sync_note = ?, last_item_count = ?, last_synced_at = ?, updated_at = ?
      WHERE connection_id = ?
    `).run(mode ?? null, note ?? null, Number(itemCount ?? 0), now, now, connectionId);
  } finally {
    db.close();
  }
}

export function listProjectConnections(dbPath) {
  const db = openConnectionsDb(dbPath);
  try {
    return db.prepare(`SELECT * FROM project_connections ORDER BY is_active DESC, updated_at DESC`).all().map(rowToConnection);
  } finally {
    db.close();
  }
}

export function getActiveProjectConnection(dbPath, defaultRepoDir = process.cwd()) {
  const all = listProjectConnections(dbPath);
  return all.find(c => c.isActive) ?? (all.length > 0 ? all[0] : ensureDefaultProjectConnection(dbPath, defaultRepoDir));
}

/**
 * Probes live GitHub Project V2 GraphQL and Repository Issues connectivity for a connection configuration.
 */
export async function probeProjectConnection(connInput, {
  defaultRepoDir = process.cwd(),
  plannerApp = null,
  allowTemporaryGhCli = true,
  skipGitHub = false,
  issueFetcher = null
} = {}) {
  const conn = connInput.connectionId ? connInput : parseGitHubProjectInput(connInput, defaultRepoDir);
  if (skipGitHub) {
    return {
      connection: conn,
      projectV2Live: false,
      repoIssuesLive: false,
      mode: 'offline_local',
      reason: 'offline',
      scopeGuidance: null
    };
  }

  let projectProbe = { live: false, reason: 'not_probed' };
  if (plannerApp?.keyPem && plannerApp?.appId) {
    try {
      const { readProject1ViaPlannerApp } = await import('./planner-broker.mjs');
      const res = await readProject1ViaPlannerApp(plannerApp.keyPem, {
        appId: plannerApp.appId,
        appSlug: plannerApp.appSlug,
        org: conn.owner,
        ownerType: conn.ownerType,
        projectNumber: conn.projectNumber
      }, plannerApp.request);
      projectProbe = { live: true, project: res.project, authSource: res.authSource };
    } catch (err) {
      projectProbe = { live: false, reason: err?.message ?? 'planner_app_failed' };
    }
  } else {
    projectProbe = probeGitHubProject1({
      owner: conn.owner,
      org: conn.owner,
      ownerType: conn.ownerType,
      projectNumber: conn.projectNumber,
      repoDir: conn.localRepoDir,
      allowTemporaryGhCli
    });
  }

  let repoIssuesLive = false;
  let openIssuesCount = 0;
  let repoError = null;
  try {
    const issues = (issueFetcher ?? fetchGitHubOpenIssues)(30, conn.localRepoDir, conn.repo);
    repoIssuesLive = Array.isArray(issues);
    openIssuesCount = Array.isArray(issues) ? issues.length : 0;
  } catch (err) {
    repoError = String(err?.stderr ?? err?.message ?? 'gh issue list failed').slice(0, 180);
  }

  const scopeGuidance = !projectProbe.live && projectProbe.reason === 'missing_read_project_scope'
    ? 'Grant project scope (`gh auth refresh -h github.com -s read:project,project`) or provision Planner App TPM2 key for full ProjectV2 column sync; open repo issues sync works immediately.'
    : null;

  return {
    connection: conn,
    projectV2Live: projectProbe.live,
    projectTitle: projectProbe.project?.title ?? null,
    projectItemCount: projectProbe.project?.items?.nodes?.length ?? null,
    authSource: projectProbe.authSource ?? (repoIssuesLive ? 'gh_repo_issues' : 'local_cache'),
    repoIssuesLive,
    openIssuesCount,
    mode: projectProbe.live ? 'project_v2_synced' : (repoIssuesLive ? 'repo_issues_synced' : 'local_offline'),
    reason: projectProbe.live ? 'ok' : (repoError ?? projectProbe.reason),
    scopeGuidance
  };
}

/**
 * Registers or updates a durable `projectConnectionWorkflow` in Temporal Server (:7233) so Temporal
 * owns the synced connection configuration and continuous task orchestration loop.
 */
export async function registerConnectionInTemporal(conn, {
  temporalAddress = '127.0.0.1:7233',
  namespace = 'default',
  taskQueue = 'pma-coord',
  rootStateDir
} = {}) {
  const clientConn = await Connection.connect({ address: temporalAddress });
  try {
    const client = new Client({ connection: clientConn, namespace });
    const workflowInput = {
      connection: conn,
      rootStateDir: resolve(rootStateDir),
      cycleOffset: 0
    };
    let handle;
    let startedNew = false;
    try {
      handle = await client.workflow.start('projectConnectionWorkflow', {
        taskQueue,
        workflowId: conn.temporalWorkflowId,
        workflowIdReusePolicy: WorkflowIdReusePolicy.ALLOW_DUPLICATE,
        args: [workflowInput]
      });
      startedNew = true;
    } catch (err) {
      if (err instanceof WorkflowExecutionAlreadyStartedError || err?.name === 'WorkflowExecutionAlreadyStartedError') {
        handle = client.workflow.getHandle(conn.temporalWorkflowId);
        await handle.signal('updateProjectConnection', conn);
        await handle.signal('triggerImmediateSync');
      } else {
        throw err;
      }
    }
    const desc = await handle.describe().catch(() => null);
    return {
      registered: true,
      startedNew,
      workflowId: conn.temporalWorkflowId,
      runId: desc?.runId ?? handle.firstExecutionRunId ?? null,
      status: desc?.status?.name ?? 'RUNNING'
    };
  } finally {
    await clientConn.close();
  }
}

export async function queryConnectionFromTemporal(workflowId, {
  temporalAddress = '127.0.0.1:7233',
  namespace = 'default'
} = {}) {
  const clientConn = await Connection.connect({ address: temporalAddress });
  try {
    const client = new Client({ connection: clientConn, namespace });
    const handle = client.workflow.getHandle(workflowId);
    const desc = await handle.describe();
    let liveState = null;
    if (desc?.status?.name === 'RUNNING') {
      liveState = await handle.query('getProjectConnectionState');
    }
    return {
      reachable: true,
      workflowId,
      runId: desc?.runId ?? null,
      workflowStatus: desc?.status?.name ?? 'UNKNOWN',
      liveState
    };
  } catch (err) {
    return {
      reachable: false,
      workflowId,
      workflowStatus: 'NOT_RUNNING',
      error: String(err?.message ?? 'Workflow not found').slice(0, 160),
      liveState: null
    };
  } finally {
    await clientConn.close();
  }
}

export async function signalConnectionInTemporal(workflowId, signalName, payload, {
  temporalAddress = '127.0.0.1:7233',
  namespace = 'default'
} = {}) {
  const clientConn = await Connection.connect({ address: temporalAddress });
  try {
    const client = new Client({ connection: clientConn, namespace });
    const handle = client.workflow.getHandle(workflowId);
    if (payload !== undefined) await handle.signal(signalName, payload);
    else await handle.signal(signalName);
    return { signaled: true, workflowId, signalName };
  } finally {
    await clientConn.close();
  }
}
