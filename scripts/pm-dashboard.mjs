// Unified AI-BOX SDLC Command Center UI + HTTP API (#54, #48, #39, #37, #10).
// Combines live 8-column Project #1 Kanban board, local AI SDLC execution, Temporal telemetry,
// reproducible patch previews, and embedded SEC-002 WebAuthn passkey approval on one loopback UI.
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDispatchableDevelopmentIssue, project1Statuses } from './github-event-router.mjs';
import { createIsolatedWorkspace, destroyIsolatedWorkspace } from './isolated-workspace.mjs';
import { deliverApprovedPatch, runBatchCoordinatedQueue, runCoordinatedMilestone } from './pm-coordinator.mjs';
import { loadOrSyncBoardAsync, moveBoardItemAsync } from './project-board-client.mjs';
import { createSec002AuthServer } from './sec002-auth-server.mjs';
import { createTemporalSdkWorker, listDispatchRecords, pollAndDispatchReadyQueue } from './temporal-dispatch.mjs';
import { getWorkflowHistory, listWorkflowRecords, startLocalTemporalDocker, temporalHealth } from './temporal-runtime.mjs';

function renderDashboardHtml(rpId) {
  const safeRp = String(rpId).replace(/[<>&"]/g, '');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>AI-BOX SDLC Command Center</title>
<style>
  :root { color-scheme: dark; font-family: Inter, system-ui, -apple-system, sans-serif; }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 20px; background: #0b1120; color: #e2e8f0; }
  header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px; margin-bottom: 18px; padding-bottom: 14px; border-bottom: 1px solid #1e293b; }
  h1 { margin: 0; font-size: 20px; }
  .pill { display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; border-radius: 999px; background: #1e293b; border: 1px solid #334155; font-size: 12px; }
  .ok { color: #4ade80; } .warn { color: #fbbf24; } .err { color: #f87171; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 14px; margin-bottom: 18px; }
  .card { background: #111a2e; border: 1px solid #24324a; border-radius: 10px; padding: 14px; }
  .kanban { display: flex; gap: 10px; overflow-x: auto; padding-bottom: 10px; margin-bottom: 18px; }
  .col { min-width: 225px; flex: 1; background: #0f172a; border: 1px solid #1e293b; border-radius: 10px; padding: 10px; }
  .col h3 { margin: 0 0 10px; font-size: 13px; text-transform: uppercase; letter-spacing: 0.04em; color: #94a3b8; display: flex; justify-content: space-between; }
  .ticket { background: #1e293b; border: 1px solid #334155; border-radius: 8px; padding: 10px; margin-bottom: 8px; font-size: 13px; }
  .ticket small { color: #94a3b8; display: block; margin-top: 4px; }
  button { background: #2563eb; color: #fff; border: 0; border-radius: 6px; padding: 7px 11px; font-size: 12px; font-weight: 600; cursor: pointer; }
  button.secondary { background: #334155; } button.success { background: #16a34a; } button.danger { background: #dc2626; }
  input, select, textarea { width: 100%; background: #0b1120; color: #e2e8f0; border: 1px solid #334155; border-radius: 6px; padding: 7px 9px; margin: 4px 0 8px; font-size: 13px; }
  pre { background: #020617; border: 1px solid #1e293b; border-radius: 6px; padding: 10px; overflow: auto; max-height: 220px; font-size: 12px; }
  a { color: #60a5fa; text-decoration: none; }
</style>
</head>
<body>
<header>
  <div>
    <h1>AI-BOX SDLC Command Center</h1>
    <small id="boardMeta" style="color:#94a3b8">Syncing board...</small>
  </div>
  <div id="telemetry" style="display:flex;flex-wrap:wrap;gap:8px;align-items:center">
    <span class="pill">Loading telemetry...</span>
  </div>
</header>

<div id="banner" class="card" style="margin-bottom:14px">Ready.</div>

<div class="grid">
  <div class="card">
    <h2 style="margin-top:0;font-size:15px">Trigger Autonomous SDLC Run</h2>
    <label>Issue # (existing open issue or new task ID)</label>
    <input id="runIssue" type="number" value="56" min="1">
    <label>Optional Custom Task Objective (leave blank to read GitHub issue)</label>
    <textarea id="runObj" rows="2" placeholder="e.g. Create a greeting helper and unit test cleanly"></textarea>
    <div style="display:flex;gap:8px;flex-wrap:wrap">
      <button id="startRunBtn">Run Architect → Dev → Test → QA → Sec</button>
      <button id="batchBtn" class="success">Run All Ready Queue</button>
      <button id="refreshBtn" class="secondary">Sync Now</button>
    </div>
  </div>

  <div class="card">
    <h2 style="margin-top:0;font-size:15px">SEC-002 Owner Passkeys (rpId: <code>${safeRp}</code>)</h2>
    <button id="enrollBtn">Enroll This Device Passkey</button>
    <div id="creds" style="margin-top:10px;font-size:13px"></div>
  </div>

  <div class="card">
    <h2 style="margin-top:0;font-size:15px">Temporal Workflows (<code>:8233</code>)</h2>
    <div id="workflows" style="font-size:12px">Loading...</div>
  </div>
</div>

<h2 style="font-size:16px;margin:0 0 10px">Morville Project #1 SDLC Board</h2>
<div id="kanban" class="kanban"></div>

<div class="grid">
  <div class="card">
    <h2 style="margin-top:0;font-size:15px">Execution Runs &amp; Patch Evidence</h2>
    <div id="runs">No runs yet in this session.</div>
  </div>
  <div class="card">
    <h2 style="margin-top:0;font-size:15px">SEC-002 Pending Approvals</h2>
    <div id="grants">No pending grants.</div>
  </div>
</div>

<script>
const b64uToBuf = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const bufToB64u = b => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const msg = (txt, cls = 'ok') => { const el = document.getElementById('banner'); el.textContent = txt; el.className = 'card ' + cls; };

async function api(path, body) {
  const res = await fetch(path, body !== undefined ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : undefined);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Request failed');
  return data;
}

async function refreshAll(forceSync = false) {
  const [board, runs, reqs, creds, tel, disp] = await Promise.all([
    api('/api/board' + (forceSync ? '?force=1' : '')), api('/api/runs'), api('/api/requests'), api('/api/credentials'), api('/api/telemetry'), api('/api/dispatches')
  ]);

  document.getElementById('boardMeta').textContent = board.mode + ' (' + (board.authSource || 'local') + ') — ' + board.githubSyncNote;
  document.getElementById('telemetry').innerHTML =
    '<span class="pill">Ollama: <strong class="' + (tel.ollamaReachable ? 'ok' : 'err') + '">' + (tel.ollamaReachable ? esc(tel.models[0] || 'UP') : 'DOWN') + '</strong></span>' +
    '<span class="pill">Temporal: <strong class="' + (tel.temporal.reachable ? 'ok' : 'warn') + '">' + (tel.temporal.reachable ? 'LIVE (:7243)' : 'OFFLINE SQLITE') + '</strong></span>' +
    '<span class="pill">Worker: <strong class="' + (tel.workerActive ? 'ok' : 'warn') + '">' + (tel.workerActive ? 'ACTIVE' : 'STANDBY') + '</strong></span>' +
    '<span class="pill">Auto-Poll Ready: <strong class="' + (tel.autoPollActive ? 'ok' : 'warn') + '">' + (tel.autoPollActive ? 'ON' : 'OFF') + '</strong></span>' +
    (tel.temporal.reachable ? '<a class="pill" target="_blank" href="http://127.0.0.1:8233">Open Temporal Web UI ↗</a>' : '');

  document.getElementById('workflows').innerHTML = (tel.workflows || []).slice(0, 6).map(w =>
    '<div style="margin-bottom:6px"><code>' + esc(w.workflowId) + '</code><br><span style="color:#94a3b8">' + esc(w.status) + '</span></div>'
  ).join('') + ((disp.dispatches || []).length ? '<hr style="border-color:#1e293b"><strong>Dedup Dispatches:</strong>' + disp.dispatches.slice(0, 4).map(d => '<div><code>#' + esc(d.issueNumber) + '</code> ' + esc(d.status) + ' (' + esc(d.workflowId) + ')</div>').join('') : '') || 'No Temporal workflows recorded yet.';

  const byCol = Object.fromEntries(board.statuses.map(s => [s, []]));
  for (const item of Object.values(board.items || {})) {
    if (byCol[item.status]) byCol[item.status].push(item);
  }
  document.getElementById('kanban').innerHTML = board.statuses.map(st => {
    const cards = byCol[st] || [];
    const nextIdx = Math.min(board.statuses.indexOf(st) + 1, board.statuses.length - 1);
    const nextSt = board.statuses[nextIdx];
    return '<div class="col"><h3><span>' + esc(st) + '</span><span>' + cards.length + '</span></h3>' +
      cards.map(c =>
        '<div class="ticket"><strong>#' + esc(c.issueNumber) + '</strong> ' + esc(c.title) +
        '<small>' + esc(c.priority || 'P1') + ' · ' + esc(c.assignedAgent || 'unassigned') +
        (c.umbrellaProtected ? ' · <span class="warn">Umbrella (Excluded)</span>' : '') +
        (c.commitSha ? ' · <code>' + esc(c.commitSha.slice(0, 8)) + '</code>' : '') + '</small>' +
        '<div style="display:flex;gap:4px;margin-top:8px;flex-wrap:wrap">' +
        (!c.umbrellaProtected ? '<button onclick="triggerIssue(' + Number(c.issueNumber) + ')">Run AI</button>' : '') +
        (nextSt !== st && !(c.umbrellaProtected && nextSt === 'Ready') ? '<button class="secondary" onclick="moveCard(' + Number(c.issueNumber) + ',\\'' + esc(nextSt) + '\\')">→ ' + esc(nextSt) + '</button>' : '') +
        '</div></div>'
      ).join('') + '</div>';
  }).join('');

  document.getElementById('creds').innerHTML = (creds.credentials || []).map(c =>
    '<div><code>' + esc(c.credentialId.slice(0, 18)) + '...</code> ' + esc(c.status) + ' (cnt=' + esc(c.signCount) + ') ' +
    (c.status === 'active' ? '<button class="danger" onclick="revokeCred(\\'' + esc(c.credentialId) + '\\')">Revoke</button>' : '') + '</div>'
  ).join('') || 'No passkey enrolled yet.';

  document.getElementById('runs').innerHTML = (runs.runs || []).map(r =>
    '<div style="border-bottom:1px solid #1e293b;padding-bottom:8px;margin-bottom:8px">' +
    '<strong>Issue #' + esc(r.issueNumber) + '</strong> · <span class="' + (r.state === 'failed' ? 'err' : 'ok') + '">' + esc(r.state) + '</span>' +
    (r.result?.testSummary ? '<br><small>' + esc(r.result.testSummary) + '</small>' : '') +
    (r.patchPreview ? '<pre>' + esc(r.patchPreview) + '</pre>' : '') +
    (r.error ? '<div class="err">' + esc(r.error) + '</div>' : '') +
    '</div>'
  ).join('') || 'No runs yet.';

  document.getElementById('grants').innerHTML = (reqs.requests || []).map(g =>
    '<div style="border-bottom:1px solid #1e293b;padding-bottom:8px;margin-bottom:8px">' +
    '<strong>' + esc(g.authId) + '</strong> (' + esc(g.status) + ')<br>' +
    '<code>' + esc(g.actionHash.slice(0, 24)) + '...</code>' +
    '<pre>' + esc(JSON.stringify(g.scope, null, 2)) + '</pre>' +
    (g.status === 'pending' ? '<button onclick="approveGrant(\\'' + esc(g.authId) + '\\')">Approve w/ Passkey</button> ' : '') +
    (g.status === 'approved' ? '<button class="success" onclick="deliverGrant(\\'' + esc(g.authId) + '\\')">Deliver Patch to Isolated Sandbox</button>' : '') +
    '</div>'
  ).join('') || 'No grants.';
}

window.moveCard = async (issueNumber, status) => {
  await api('/api/board/move', { issueNumber, status });
  msg('Moved #' + issueNumber + ' -> ' + status);
  await refreshAll();
};

window.triggerIssue = async issueNumber => {
  const objective = document.getElementById('runObj').value.trim();
  await api('/api/runs/start', { issueNumber, objective: objective || undefined });
  msg('Started SDLC coordinator run for #' + issueNumber);
  await refreshAll();
};

document.getElementById('startRunBtn').onclick = () => triggerIssue(Number(document.getElementById('runIssue').value || '56'));
document.getElementById('batchBtn').onclick = async () => {
  const res = await api('/api/runs/batch', {});
  msg('Started batch SDLC queue across ' + res.readyCount + ' Ready issue(s).');
  await refreshAll();
};
document.getElementById('refreshBtn').onclick = () => refreshAll(true).then(() => msg('Synced board cleanly.'));

document.getElementById('enrollBtn').onclick = async () => {
  try {
    const opts = await api('/api/enroll/options', {});
    const cred = await navigator.credentials.create({
      publicKey: { ...opts, challenge: b64uToBuf(opts.challenge), user: { ...opts.user, id: b64uToBuf(opts.user.id) } }
    });
    await api('/api/enroll/verify', {
      enrollmentId: opts.enrollmentId,
      response: { clientDataJSON: bufToB64u(cred.response.clientDataJSON), attestationObject: bufToB64u(cred.response.attestationObject) }
    });
    msg('Enrolled passkey.');
    await refreshAll();
  } catch (e) { msg('Enroll error: ' + e.message, 'err'); }
};

window.approveGrant = async authId => {
  try {
    const opts = await api('/api/authorize/options', { authId });
    const cred = await navigator.credentials.get({
      publicKey: {
        challenge: b64uToBuf(opts.challenge),
        rpId: opts.rpId,
        userVerification: 'required',
        allowCredentials: opts.allowCredentials.map(id => ({ type: 'public-key', id: b64uToBuf(id) }))
      }
    });
    await api('/api/authorize/verify', {
      authId,
      credentialId: cred.id,
      response: { clientDataJSON: bufToB64u(cred.response.clientDataJSON), authenticatorData: bufToB64u(cred.response.authenticatorData), signature: bufToB64u(cred.response.signature) }
    });
    msg('Approved grant ' + authId);
    await refreshAll();
  } catch (e) { msg('Approve error: ' + e.message, 'err'); }
};

window.deliverGrant = async authId => {
  try {
    const out = await api('/api/runs/deliver', { authId });
    msg('Delivered cleanly: HEAD ' + out.deliveredHeadSha.slice(0, 12));
    await refreshAll();
  } catch (e) { msg('Deliver error: ' + e.message, 'err'); }
};

window.revokeCred = async credentialId => {
  await api('/api/credentials/revoke', { credentialId });
  msg('Credential revoked.');
  await refreshAll();
};

refreshAll();
setInterval(() => refreshAll().catch(() => {}), 5000);
</script>
</body>
</html>`;
}

/**
 * Creates the full SDLC Command Center HTTP server unifying Board + Orchestrator + Temporal + SEC-002 WebAuthn UI.
 */
export function createPmDashboardServer(opts) {
  const repoDir = resolve(opts.repoDir ?? process.cwd());
  const stateDir = resolve(opts.stateDir);
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  chmodSync(stateDir, 0o700);

  const dbPath = opts.dbPath ?? join(stateDir, 'sec002-auth.sqlite');
  const dispatchDbPath = opts.dispatchDbPath ?? join(stateDir, 'temporal-dispatch.sqlite');
  const ollamaUrl = opts.ollamaUrl ?? 'http://127.0.0.1:11434';
  const temporalHttpUrl = opts.temporalHttpUrl ?? 'http://127.0.0.1:7243';
  const temporalAddress = opts.temporalAddress ?? '127.0.0.1:7233';
  const allowTemporaryGhCli = opts.allowTemporaryGhCli ?? true;
  const rpId = opts.rpId ?? 'localhost';
  const runs = [];
  let workerHandle = null;
  let pollTimer = null;
  let autoPollActive = false;

  const server = createSec002AuthServer({
    dbPath,
    rpId,
    host: opts.host ?? '127.0.0.1',
    port: opts.port ?? 0,
    expectedOrigin: opts.expectedOrigin,
    customHandler: async (req, res, { url, sendJson, sendHtml, readJsonBody }) => {
      if (req.method === 'GET' && url.pathname === '/') {
        sendHtml(res, 200, renderDashboardHtml(rpId));
        return true;
      }

      if (req.method === 'GET' && url.pathname === '/api/board') {
        const force = url.searchParams.get('force') === '1';
        const board = await loadOrSyncBoardAsync(stateDir, {
          repoDir,
          plannerApp: opts.plannerApp,
          allowTemporaryGhCli,
          skipGitHub: opts.skipGitHub,
          issueFetcher: opts.issueFetcher,
          syncTtlMs: 20_000,
          force
        });
        sendJson(res, 200, { ...board, statuses: project1Statuses });
        return true;
      }

      if (req.method === 'POST' && url.pathname === '/api/board/move') {
        const body = await readJsonBody(req);
        const patch = {};
        if (body.status !== undefined) patch.status = body.status;
        if (body.assignedAgent !== undefined) patch.assignedAgent = body.assignedAgent;
        if (body.priority !== undefined) patch.priority = body.priority;
        if (body.dependsOn !== undefined) patch.dependsOn = body.dependsOn;
        if (body.status === 'Ready') patch.dispatchEpoch = Date.now();
        try {
          const moved = await moveBoardItemAsync(stateDir, Number(body.issueNumber), patch, {
            repoDir,
            plannerApp: opts.plannerApp,
            allowTemporaryGhCli,
            skipGitHub: opts.skipGitHub
          });
          sendJson(res, 200, moved);
        } catch (err) {
          sendJson(res, 400, { error: err?.message ?? 'Invalid board move.' });
        }
        return true;
      }

      if (req.method === 'GET' && url.pathname === '/api/dispatches') {
        sendJson(res, 200, { dispatches: listDispatchRecords(dispatchDbPath) });
        return true;
      }

      if (req.method === 'POST' && url.pathname === '/api/poller/tick') {
        const polled = await pollAndDispatchReadyQueue({
          stateDir,
          repoDir,
          dbPath: dispatchDbPath,
          temporalAddress,
          plannerApp: opts.plannerApp,
          allowTemporaryGhCli,
          skipGitHub: opts.skipGitHub,
          issueFetcher: opts.issueFetcher
        });
        sendJson(res, 200, polled);
        return true;
      }

      if (req.method === 'GET' && url.pathname === '/api/temporal/history') {
        const wfId = url.searchParams.get('workflowId') ?? '';
        const history = await getWorkflowHistory(temporalHttpUrl, wfId);
        sendJson(res, 200, { workflowId: wfId, events: history });
        return true;
      }

      if (req.method === 'GET' && url.pathname === '/api/telemetry') {
        const temporal = await temporalHealth(temporalHttpUrl);
        const workflows = temporal.reachable ? await listWorkflowRecords(temporalHttpUrl) : [];
        let ollamaReachable = false;
        let models = [];
        try {
          const r = await fetch(`${ollamaUrl}/api/tags`, { signal: AbortSignal.timeout(2000) });
          if (r.ok) {
            const d = await r.json();
            ollamaReachable = true;
            models = (d.models ?? []).map(m => m.name);
          }
        } catch { /* ignore */ }
        sendJson(res, 200, {
          ollamaReachable,
          models,
          temporal,
          workflows,
          workerActive: Boolean(workerHandle),
          autoPollActive
        });
        return true;
      }

      if (req.method === 'GET' && url.pathname === '/api/runs') {
        sendJson(res, 200, { runs: [...runs].reverse() });
        return true;
      }

      if (req.method === 'POST' && url.pathname === '/api/runs/start') {
        const body = await readJsonBody(req);
        const issueNumber = Number(body.issueNumber);
        if (!Number.isSafeInteger(issueNumber) || issueNumber <= 0) {
          sendJson(res, 400, { error: 'Valid issueNumber is required.' });
          return true;
        }
        if (!isDispatchableDevelopmentIssue(issueNumber) && !opts.allowUmbrellaManual) {
          sendJson(res, 400, { error: `Issue #${issueNumber} is an umbrella/subordinate milestone and is protected from independent coding dispatch.` });
          return true;
        }
        const entry = {
          runId: `run-${issueNumber}-${Date.now().toString(36)}`,
          issueNumber,
          state: 'running',
          startedAt: Date.now(),
          result: null,
          patchPreview: null,
          error: null
        };
        runs.push(entry);

        const ticketSnapshot = body.objective
          ? { issue: { number: issueNumber, title: String(body.objective).slice(0, 120), body: String(body.objective) }, comments: [] }
          : undefined;

        const runner = opts.coordinatorFn ?? runCoordinatedMilestone;
        Promise.resolve().then(() => runner({
          repoDir,
          stateDir,
          authDbPath: dbPath,
          issueNumber,
          ticketSnapshot,
          ollamaUrl,
          temporalHttpUrl,
          model: opts.model,
          targetPrefix: opts.targetPrefix ?? '',
          allowUmbrellaManual: opts.allowUmbrellaManual,
          testRunner: opts.testRunner
        })).then(result => {
          entry.state = result.status;
          entry.result = result;
          if (result.patchPath && existsSync(result.patchPath)) {
            entry.patchPreview = readFileSync(result.patchPath, 'utf8').slice(0, 4000);
          }
        }).catch(err => {
          entry.state = 'failed';
          entry.error = err?.message ?? 'Run failed';
        });

        sendJson(res, 202, { accepted: true, runId: entry.runId, issueNumber });
        return true;
      }

      if (req.method === 'POST' && url.pathname === '/api/runs/batch') {
        const board = await loadOrSyncBoardAsync(stateDir, {
          repoDir,
          plannerApp: opts.plannerApp,
          allowTemporaryGhCli,
          skipGitHub: opts.skipGitHub,
          issueFetcher: opts.issueFetcher
        });
        const readyCount = board.reconciled.dispatchableReadyQueue.length;
        const batchEntry = {
          runId: `batch-${Date.now().toString(36)}`,
          issueNumber: readyCount > 0 ? board.reconciled.dispatchableReadyQueue[0].issueNumber : 0,
          state: 'running',
          startedAt: Date.now(),
          result: null,
          patchPreview: null,
          error: null
        };
        runs.push(batchEntry);
        Promise.resolve().then(() => runBatchCoordinatedQueue({
          projectItems: Object.values(board.items),
          ticketsByIssue: body.ticketsByIssue,
          repoDir,
          stateDir,
          authDbPath: dbPath,
          ollamaUrl,
          temporalHttpUrl,
          model: opts.model,
          targetPrefix: opts.targetPrefix ?? '',
          testRunner: opts.testRunner
        })).then(batchRes => {
          batchEntry.state = batchRes.escalatedCount > 0 ? 'escalated' : 'ready_for_chief_review';
          batchEntry.result = batchRes;
          const firstWithPatch = batchRes.results?.find(r => r?.patchPath && existsSync(r.patchPath));
          if (firstWithPatch) {
            batchEntry.patchPreview = readFileSync(firstWithPatch.patchPath, 'utf8').slice(0, 4000);
          }
        }).catch(err => {
          batchEntry.state = 'failed';
          batchEntry.error = err?.message ?? 'Batch run failed';
        });
        sendJson(res, 202, {
          accepted: true,
          runId: batchEntry.runId,
          readyCount,
          skippedUmbrellaIssues: board.reconciled.excludedUmbrellaIssues
        });
        return true;
      }

      if (req.method === 'POST' && url.pathname === '/api/runs/deliver') {
        const body = await readJsonBody(req);
        let match = [...runs].reverse().find(r => r.result?.sec002Grant?.authId === body.authId);
        let action = match?.result?.sec002Grant?.action;
        let patchPath = match?.result?.patchPath;
        let issueNumber = match?.issueNumber;

        if (!match && existsSync(stateDir)) {
          for (const f of readdirSync(stateDir)) {
            if (!/^evidence-issue-\d+\.json$/.test(f)) continue;
            const ev = JSON.parse(readFileSync(join(stateDir, f), 'utf8'));
            if (ev?.sec002Grant?.authId === body.authId) {
              patchPath = ev.patchPath;
              issueNumber = ev.evidence?.issueNumber;
              action = {
                operation: 'submit_coordinated_milestone',
                issueNumber,
                milestoneId: ev.evidence?.milestoneId,
                baseSha: ev.baseSha,
                commitSha: ev.commitSha,
                changedFiles: ev.changedFiles,
                testsPassed: true,
                tasksVerified: ev.evidence?.tasksVerified
              };
              break;
            }
          }
        }
        if (!action || !patchPath) {
          sendJson(res, 404, { error: 'Matching run grant or patch artifact not found.' });
          return true;
        }

        const ws = createIsolatedWorkspace(repoDir);
        try {
          const delivered = deliverApprovedPatch({
            authDbPath: dbPath,
            authId: body.authId,
            action,
            patchPath,
            targetRepoDir: ws.workspaceDir,
            stateDir,
            branchName: `ai-box/issue-${issueNumber}`,
            pushBranch: Boolean(body.pushBranch),
            createPr: Boolean(body.createPr),
            prTitle: body.prTitle
          });
          sendJson(res, 200, delivered);
        } catch (err) {
          sendJson(res, 400, { error: err?.message ?? 'Passkey authorization enforcement rejected delivery.' });
        } finally {
          destroyIsolatedWorkspace(ws.parentDir);
        }
        return true;
      }

      return false;
    }
  });

  const baseListen = server.listen.bind(server);
  const baseClose = server.close.bind(server);
  server.listen = async port => {
    const addr = await baseListen(port);
    if (opts.startWorker) {
      workerHandle = await createTemporalSdkWorker({
        temporalAddress,
        activityDefaults: {
          repoDir,
          stateDir,
          authDbPath: dbPath,
          ollamaUrl,
          temporalHttpUrl,
          model: opts.model,
          targetPrefix: opts.targetPrefix ?? '',
          plannerApp: opts.plannerApp,
          allowTemporaryGhCli,
          skipGitHub: opts.skipGitHub,
          testRunner: opts.testRunner
        }
      });
    }
    if (opts.autoPollMs && opts.autoPollMs > 0) {
      autoPollActive = true;
      pollTimer = setInterval(() => {
        pollAndDispatchReadyQueue({
          stateDir,
          repoDir,
          dbPath: dispatchDbPath,
          temporalAddress,
          plannerApp: opts.plannerApp,
          allowTemporaryGhCli,
          skipGitHub: opts.skipGitHub,
          issueFetcher: opts.issueFetcher
        }).catch(() => {});
      }, opts.autoPollMs);
    }
    return addr;
  };
  server.close = async () => {
    autoPollActive = false;
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    if (workerHandle) { await workerHandle.shutdown(); workerHandle = null; }
    await baseClose();
  };
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const flag = (name, def = '') => {
    const idx = args.indexOf(name);
    return idx >= 0 && args[idx + 1] ? args[idx + 1] : def;
  };
  const stateDir = flag('--state-dir', join(homedir(), '.local', 'state', 'project-manager-agent'));
  const port = Number(flag('--port', '8787'));
  const rpId = flag('--rp-id', 'localhost');
  if (!args.includes('--no-temporal')) {
    try { await startLocalTemporalDocker(); } catch (e) { console.warn('Temporal Docker note:', e.message); }
  }
  const srv = createPmDashboardServer({
    stateDir,
    rpId,
    startWorker: !args.includes('--no-worker'),
    autoPollMs: args.includes('--no-auto-poll') ? 0 : Number(flag('--poll-ms', '15000'))
  });
  const addr = await srv.listen(port);
  console.log(`AI-BOX SDLC Command Center running at http://localhost:${addr.port}`);
}
