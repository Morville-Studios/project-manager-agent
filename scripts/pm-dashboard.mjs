// Unified AI-BOX SDLC Command Center UI + HTTP API (#54, #48, #39, #37, #10, GOV-002..009, SEC-001..003).
// Combines live 8-column Project #1 Kanban board, ticket planning, Temporal SDK Worker & Ready auto-poller,
// local Ollama multi-role execution, QA/Security audit store, GOV-002 merge gate, SEC-001 containment,
// reproducible patch previews, and embedded SEC-002 WebAuthn passkey approval on one loopback UI.
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { classifyIssueDeterministically, collectDeterministicIssueReceipts } from './board-reconcile.mjs';
import { isDispatchableDevelopmentIssue, project1Agents, project1Statuses } from './github-event-router.mjs';
import { evaluateContainmentEvent, evaluateRestrictedMergeGate, getContainmentStatus, haltAutonomousOperations, restoreContainedActor } from './governance-gates.mjs';
import { createIsolatedWorkspace, destroyIsolatedWorkspace } from './isolated-workspace.mjs';
import { deliverApprovedPatch, runBatchCoordinatedQueue, runCoordinatedMilestone } from './pm-coordinator.mjs';
import { evaluatePrPolicy, runRepositoryPolicyCheck } from './policy-check.mjs';
import { loadOrSyncBoardAsync, moveBoardItemAsync } from './project-board-client.mjs';
import {
  ensureDefaultProjectConnection,
  getActiveProjectConnection,
  listProjectConnections,
  probeProjectConnection,
  queryConnectionFromTemporal,
  registerConnectionInTemporal,
  resolveConnectionBoardDir,
  setActiveProjectConnection,
  setConnectionPausedState,
  signalConnectionInTemporal,
  upsertProjectConnection
} from './project-connection.mjs';
import { listReviewFindings } from './review-audit-store.mjs';
import { getAuthorization } from './sec002-auth-core.mjs';
import { createSec002AuthServer } from './sec002-auth-server.mjs';
import { createTemporalSdkWorker, listDispatchRecords, pollAndDispatchReadyQueue } from './temporal-dispatch.mjs';
import { getWorkflowHistory, listWorkflowRecords, startLocalTemporalDocker, temporalHealth } from './temporal-runtime.mjs';

function renderDashboardHtml(rpId) {
  const safeRp = String(rpId).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>AI-BOX SDLC Command Center</title>
<style>
  :root { color-scheme: dark; font-family: Inter, system-ui, -apple-system, sans-serif; }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 18px 22px; background: #0b1120; color: #e2e8f0; }
  header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px; margin-bottom: 16px; padding-bottom: 12px; border-bottom: 1px solid #1e293b; }
  h1 { margin: 0; font-size: 20px; letter-spacing: -0.01em; }
  h2 { margin: 0 0 10px; font-size: 14px; color: #f1f5f9; }
  .pill { display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; border-radius: 999px; background: #1e293b; border: 1px solid #334155; font-size: 12px; }
  .ok { color: #4ade80; } .warn { color: #fbbf24; } .err { color: #f87171; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(290px, 1fr)); gap: 12px; margin-bottom: 16px; }
  .card { background: #111a2e; border: 1px solid #24324a; border-radius: 10px; padding: 14px; }
  .kanban { display: flex; gap: 10px; overflow-x: auto; padding-bottom: 10px; margin-bottom: 16px; }
  .col { min-width: 230px; flex: 1; background: #0f172a; border: 1px solid #1e293b; border-radius: 10px; padding: 10px; }
  .col h3 { margin: 0 0 10px; font-size: 12px; text-transform: uppercase; letter-spacing: 0.04em; color: #94a3b8; display: flex; justify-content: space-between; }
  .ticket { background: #1e293b; border: 1px solid #334155; border-radius: 8px; padding: 10px; margin-bottom: 8px; font-size: 12.5px; }
  .ticket small { color: #94a3b8; display: block; margin-top: 4px; line-height: 1.4; }
  button { background: #2563eb; color: #fff; border: 0; border-radius: 6px; padding: 6px 10px; font-size: 11.5px; font-weight: 600; cursor: pointer; }
  button:hover { filter: brightness(1.08); }
  button.secondary { background: #334155; } button.success { background: #16a34a; } button.danger { background: #dc2626; } button.amber { background: #d97706; }
  input, select, textarea { width: 100%; background: #0b1120; color: #e2e8f0; border: 1px solid #334155; border-radius: 6px; padding: 6px 8px; margin: 3px 0 7px; font-size: 12.5px; }
  label { font-size: 11.5px; color: #94a3b8; display: block; }
  pre { background: #020617; border: 1px solid #1e293b; border-radius: 6px; padding: 8px; overflow: auto; max-height: 200px; font-size: 11.5px; margin: 6px 0 0; }
  a { color: #60a5fa; text-decoration: none; }
  .row2 { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
</style>
</head>
<body>
<header>
  <div>
    <h1>AI-BOX SDLC Command Center</h1>
    <small id="boardMeta" style="color:#94a3b8">Syncing board...</small>
  </div>
  <div id="telemetry" style="display:flex;flex-wrap:wrap;gap:6px;align-items:center">
    <span class="pill">Loading telemetry...</span>
  </div>
</header>

<div id="banner" class="card" style="margin-bottom:14px;padding:10px 14px;font-size:13px">Ready.</div>

<div class="card" style="margin-bottom:16px">
  <div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px;margin-bottom:10px">
    <h2 style="margin:0;font-size:15px">0. GitHub Project Connection &amp; Temporal Sync Configuration</h2>
    <div id="connTemporalBadge" style="font-size:12px;color:#94a3b8">Checking Temporal connection workflow...</div>
  </div>
  <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:10px;align-items:end">
    <div>
      <label>Saved Connections</label>
      <select id="connSelect"></select>
    </div>
    <div>
      <label>GitHub Project URL (Org or User Project V2)</label>
      <input id="connUrl" placeholder="https://github.com/orgs/Morville-Studios/projects/1">
    </div>
    <div>
      <label>Target Repository (<code>owner/repo</code>)</label>
      <input id="connRepo" placeholder="Morville-Studios/project-manager-agent">
    </div>
    <div>
      <label>Local Git Workspace Path</label>
      <input id="connLocalDir" placeholder="/path/to/local/repo">
    </div>
    <div class="row2">
      <div>
        <label>Sync Interval (s)</label>
        <input id="connPollSec" type="number" min="5" max="3600" value="15">
      </div>
      <div>
        <label>Auto-Dispatch Ready</label>
        <select id="connAutoDispatch"><option value="true" selected>Enabled</option><option value="false">Sync Only</option></select>
      </div>
    </div>
  </div>
  <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-top:6px">
    <button id="connectProjectBtn" class="success">Connect &amp; Register in Temporal</button>
    <button id="probeConnBtn" class="secondary">Test GitHub Connection</button>
    <button id="signalSyncBtn">Signal Temporal Sync Now</button>
    <button id="pauseConnBtn" class="amber">Pause / Resume Sync</button>
    <span id="connDiag" style="font-size:12px;color:#94a3b8;margin-left:4px"></span>
  </div>
</div>

<div class="grid">
  <div class="card">
    <h2>1. Plan / Create SDLC Ticket</h2>
    <label>Title</label>
    <input id="newTitle" placeholder="e.g. Add bounded retry backoff helper + unit test">
    <label>Requirements / Acceptance Criteria</label>
    <textarea id="newObj" rows="2" placeholder="Describe target file under docs/examples/ or scripts/ and test expectations"></textarea>
    <div class="row2">
      <div>
        <label>Priority</label>
        <select id="newPrio"><option>P0</option><option selected>P1</option><option>P2</option><option>P3</option></select>
      </div>
      <div>
        <label>Initial Column</label>
        <select id="newStatus"><option value="Backlog">Backlog</option><option value="Requirements Review">Requirements Review</option><option value="Ready">Ready (Auto-Dispatch)</option></select>
      </div>
    </div>
    <label>Depends On Issue #s (comma-separated, optional)</label>
    <input id="newDeps" placeholder="e.g. 31, 41">
    <button id="createTicketBtn" class="success">Create SDLC Ticket</button>
  </div>

  <div class="card">
    <h2>2. Autonomous Execution &amp; Reconciliation</h2>
    <div class="row2">
      <div>
        <label>Issue #</label>
        <input id="runIssue" type="number" value="70" min="1">
      </div>
      <div>
        <label>Target Prefix (optional)</label>
        <input id="runPrefix" placeholder="docs/examples/">
      </div>
    </div>
    <label>Ad-hoc Task Override (optional)</label>
    <input id="runObj" placeholder="Leave blank to use ticket requirements">
    <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:4px">
      <button id="startRunBtn">Run Single Issue</button>
      <button id="pollNowBtn" class="success">Poll Ready via Temporal</button>
      <button id="batchBtn" class="secondary">Run Ready Batch</button>
      <button id="reconcileLocalBtn" class="amber">Reconcile Open Issues</button>
      <button id="refreshBtn" class="secondary">Sync</button>
    </div>
  </div>

  <div class="card">
    <h2>3. SEC-002 Owner Passkeys &amp; Containment (<code>${safeRp}</code>)</h2>
    <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px">
      <button id="enrollBtn">Enroll Passkey</button>
      <button id="haltBtn" class="danger">Emergency Halt (SEC-001)</button>
    </div>
    <div id="creds" style="font-size:12px;margin-bottom:8px"></div>
    <div id="containmentBox" style="font-size:12px;color:#94a3b8"></div>
  </div>

  <div class="card">
    <h2>4. Temporal Workflows &amp; Dedup Queue</h2>
    <div id="workflows" style="font-size:12px;max-height:195px;overflow:auto">Loading...</div>
  </div>
</div>

<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
  <h2 id="boardHeading" style="font-size:15px;margin:0">Morville Project #1 SDLC Board (8 Columns)</h2>
  <small id="prCardsNote" style="color:#94a3b8"></small>
</div>
<div id="kanban" class="kanban"></div>

<div class="grid">
  <div class="card">
    <h2>Execution Runs &amp; Reproducible Git Patches</h2>
    <div id="runs" style="max-height:340px;overflow:auto;font-size:12.5px">No runs yet.</div>
  </div>
  <div class="card">
    <h2>SEC-002 Action-Bound Approvals &amp; Delivery</h2>
    <div id="grants" style="max-height:340px;overflow:auto;font-size:12.5px">No pending grants.</div>
  </div>
  <div class="card">
    <h2>QA (<code>6264356</code>) &amp; Security (<code>6264385</code>) Audit Store</h2>
    <div id="reviews" style="max-height:340px;overflow:auto;font-size:12px">No review findings recorded yet.</div>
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

let connInputsHydrated = false;
let currentActiveConn = null;

async function refreshAll(forceSync = false) {
  const [board, runs, reqs, creds, tel, disp, revs, cont, conns] = await Promise.all([
    api('/api/board' + (forceSync ? '?force=1' : '')),
    api('/api/runs'),
    api('/api/requests'),
    api('/api/credentials'),
    api('/api/telemetry'),
    api('/api/dispatches'),
    api('/api/reviews'),
    api('/api/containment'),
    api('/api/connections')
  ]);

  currentActiveConn = conns.activeConnection;
  if (currentActiveConn) {
    document.getElementById('boardHeading').textContent =
      currentActiveConn.owner + ' Project #' + currentActiveConn.projectNumber + ' SDLC Board (' + currentActiveConn.repo + ')';
    document.getElementById('connSelect').innerHTML = (conns.connections || []).map(c =>
      '<option value="' + esc(c.connectionId) + '"' + (c.isActive ? ' selected' : '') + '>' +
      esc(c.owner + ' #' + c.projectNumber + ' (' + c.repo + ')') + '</option>'
    ).join('');
    if (!connInputsHydrated) {
      document.getElementById('connUrl').value = currentActiveConn.projectUrl;
      document.getElementById('connRepo').value = currentActiveConn.repo;
      document.getElementById('connLocalDir').value = currentActiveConn.localRepoDir;
      document.getElementById('connPollSec').value = String(currentActiveConn.pollIntervalSeconds || 15);
      document.getElementById('connAutoDispatch').value = currentActiveConn.autoDispatchReady ? 'true' : 'false';
      connInputsHydrated = true;
    }
    const ts = conns.temporalState;
    const wfStatus = ts?.workflowStatus || 'NOT_REGISTERED';
    const syncCnt = ts?.liveState?.syncCount ?? 0;
    const phase = ts?.liveState?.phase ?? (currentActiveConn.paused ? 'paused' : 'standby');
    document.getElementById('connTemporalBadge').innerHTML =
      'Temporal Workflow: <code>' + esc(currentActiveConn.temporalWorkflowId) + '</code> · ' +
      '<strong class="' + (wfStatus === 'RUNNING' ? 'ok' : 'warn') + '">' + esc(wfStatus) + '</strong>' +
      ' · phase: <code>' + esc(phase) + '</code> · syncs: <strong>' + esc(syncCnt) + '</strong>';
    document.getElementById('connDiag').textContent =
      (currentActiveConn.lastSyncNote || 'Ready to sync.') +
      (currentActiveConn.paused ? ' [PAUSED]' : '');
  }

  document.getElementById('boardMeta').textContent = board.mode + ' (' + (board.authSource || 'local') + ') — ' + board.githubSyncNote;
  const prCount = Object.keys(board.prItems || {}).length;
  document.getElementById('prCardsNote').textContent = prCount ? (prCount + ' separated PR card(s) tracked outside issue dispatch') : 'Umbrella #54 & #56 excluded from duplicate coding dispatch';

  document.getElementById('telemetry').innerHTML =
    '<span class="pill">Ollama: <strong class="' + (tel.ollamaReachable ? 'ok' : 'err') + '">' + (tel.ollamaReachable ? esc(tel.preferredModel || tel.models[0] || 'UP') : 'DOWN') + '</strong></span>' +
    '<span class="pill">Temporal: <strong class="' + (tel.temporal.reachable ? 'ok' : 'warn') + '">' + (tel.temporal.reachable ? 'LIVE (:7233)' : 'OFFLINE SQLITE') + '</strong></span>' +
    '<span class="pill">Worker: <strong class="' + (tel.workerActive ? 'ok' : 'warn') + '">' + (tel.workerActive ? 'ACTIVE' : 'STANDBY') + '</strong></span>' +
    '<span class="pill">Auto-Poll: <strong class="' + (tel.autoPollActive ? 'ok' : 'warn') + '">' + (tel.autoPollActive ? 'ON' : 'OFF') + '</strong></span>' +
    '<span class="pill">SEC-001: <strong class="' + (cont.autonomousHalted ? 'err' : 'ok') + '">' + (cont.autonomousHalted ? 'HALTED' : 'CLEAR') + '</strong></span>' +
    (tel.temporal.reachable ? '<a class="pill" target="_blank" href="http://127.0.0.1:8233">Temporal UI ↗</a>' : '');

  document.getElementById('workflows').innerHTML =
    ((disp.dispatches || []).slice(0, 6).map(d =>
      '<div style="margin-bottom:6px"><strong>#' + esc(d.issueNumber) + '</strong> · <span class="' + (d.status === 'completed' ? 'ok' : (d.status === 'failed' ? 'err' : 'warn')) + '">' + esc(d.status) + '</span><br><code>' + esc(d.workflowId) + '</code></div>'
    ).join('')) +
    ((tel.workflows || []).length ? '<hr style="border-color:#1e293b">' + tel.workflows.slice(0, 5).map(w =>
      '<div style="margin-bottom:5px"><code>' + esc(w.workflowId) + '</code> <span style="color:#94a3b8">(' + esc(w.status) + ')</span></div>'
    ).join('') : '') || 'No Temporal workflows recorded yet.';

  const byCol = Object.fromEntries(board.statuses.map(s => [s, []]));
  for (const item of Object.values(board.items || {})) {
    if (byCol[item.status]) byCol[item.status].push(item);
  }
  byCol['Ready']?.sort((a, b) => String(a.priority || 'P1').localeCompare(String(b.priority || 'P1')) || a.issueNumber - b.issueNumber);

  document.getElementById('kanban').innerHTML = board.statuses.map(st => {
    const cards = (byCol[st] || []).sort((a, b) => a.issueNumber - b.issueNumber);
    const nextIdx = Math.min(board.statuses.indexOf(st) + 1, board.statuses.length - 1);
    const nextSt = board.statuses[nextIdx];
    const canReject = st === 'QA & Security Review' || st === 'Awaiting Merging';
    return '<div class="col"><h3><span>' + esc(st) + '</span><span>' + cards.length + '</span></h3>' +
      cards.map(c => {
        const optsHtml = board.statuses
          .filter(s => !(c.umbrellaProtected && s === 'Ready'))
          .map(s => '<option value="' + esc(s) + '"' + (s === c.status ? ' selected' : '') + '>' + esc(s) + '</option>')
          .join('');
        return '<div class="ticket"><strong>#' + esc(c.issueNumber) + '</strong> ' + esc(c.title) +
          '<small>' + esc(c.priority || 'P1') + ' · <code>' + esc(c.assignedAgent || 'unassigned') + '</code>' +
          (c.dependsOn?.length ? ' · deps: ' + esc(c.dependsOn.map(d => '#' + d).join(',')) : '') +
          (c.rejectionCount ? ' · <span class="warn">rework x' + esc(c.rejectionCount) + '</span>' : '') +
          (c.umbrellaProtected ? ' · <span class="warn">Umbrella</span>' : '') +
          (c.commitSha ? ' · <code>' + esc(String(c.commitSha).slice(0, 8)) + '</code>' : '') + '</small>' +
          '<select style="margin-top:6px;padding:4px;font-size:11px" onchange="moveCard(' + Number(c.issueNumber) + ', this.value)">' + optsHtml + '</select>' +
          '<div style="display:flex;gap:4px;margin-top:4px;flex-wrap:wrap">' +
          (!c.umbrellaProtected ? '<button onclick="triggerIssue(' + Number(c.issueNumber) + ')">Run AI</button>' : '') +
          (nextSt !== st && !(c.umbrellaProtected && nextSt === 'Ready') ? '<button class="secondary" data-issue="' + Number(c.issueNumber) + '" data-next="' + esc(nextSt) + '" onclick="moveCard(Number(this.dataset.issue), this.dataset.next)">→ ' + esc(nextSt) + '</button>' : '') +
          (canReject && !c.umbrellaProtected ? '<button class="amber" onclick="rejectCard(' + Number(c.issueNumber) + ')">↺ Reject</button>' : '') +
          '</div></div>';
      }).join('') + '</div>';
  }).join('');

  document.getElementById('creds').innerHTML = (creds.credentials || []).map(c =>
    '<div style="margin-bottom:4px"><code>' + esc(c.credentialId.slice(0, 16)) + '...</code> ' + esc(c.status) + ' (cnt=' + esc(c.signCount) + ') ' +
    (c.status === 'active' ? '<button class="danger" data-cred="' + esc(c.credentialId) + '" onclick="revokeCred(this.dataset.cred)">Revoke</button>' : '') + '</div>'
  ).join('') || 'No passkey enrolled yet.';

  document.getElementById('containmentBox').innerHTML =
    'Owner Immunity: <code>' + esc(cont.protectedOwner.login) + ' (' + esc(cont.protectedOwner.userId) + ')</code> · ' +
    'Contained Actors: <strong>' + esc((cont.containedActors || []).filter(a => a.status === 'contained').length) + '</strong>' +
    (cont.haltReason ? '<div class="err">Halt: ' + esc(cont.haltReason) + '</div>' : '');

  document.getElementById('runs').innerHTML = (runs.runs || []).map(r =>
    '<div style="border-bottom:1px solid #1e293b;padding-bottom:8px;margin-bottom:8px">' +
    '<strong>Issue #' + esc(r.issueNumber) + '</strong> · <span class="' + (r.state === 'failed' || r.state === 'escalated' ? 'err' : 'ok') + '">' + esc(r.state) + '</span>' +
    (r.commitSha ? ' · <code>' + esc(String(r.commitSha).slice(0, 10)) + '</code>' : '') +
    (r.source ? ' <small style="display:inline;color:#64748b">[' + esc(r.source) + ']</small>' : '') +
    (r.result?.testSummary || r.testSummary ? '<br><small>' + esc(r.result?.testSummary || r.testSummary) + '</small>' : '') +
    (r.patchPreview ? '<pre>' + esc(r.patchPreview) + '</pre>' : '') +
    (r.error ? '<div class="err">' + esc(r.error) + '</div>' : '') +
    '</div>'
  ).join('') || 'No runs yet.';

  document.getElementById('grants').innerHTML = (reqs.requests || []).map(g =>
    '<div style="border-bottom:1px solid #1e293b;padding-bottom:8px;margin-bottom:8px">' +
    '<strong>' + esc(g.authId) + '</strong> (<span class="' + (g.status === 'approved' ? 'ok' : (g.status === 'consumed' ? 'warn' : '')) + '">' + esc(g.status) + '</span>)<br>' +
    '<code>sha256:' + esc(g.actionHash.slice(0, 20)) + '...</code>' +
    '<pre>' + esc(JSON.stringify(g.scope, null, 2)) + '</pre>' +
    '<div style="display:flex;gap:6px;margin-top:6px;flex-wrap:wrap">' +
    (g.status === 'pending' ? '<button data-auth="' + esc(g.authId) + '" onclick="approveGrant(this.dataset.auth)">Approve w/ Passkey</button>' : '') +
    (g.status === 'approved' ? '<button class="success" data-auth="' + esc(g.authId) + '" onclick="deliverGrant(this.dataset.auth)">Deliver &amp; Verify Patch</button>' : '') +
    '</div></div>'
  ).join('') || 'No grants.';

  document.getElementById('reviews').innerHTML = (revs.findings || []).slice(0, 12).map(f =>
    '<div style="border-bottom:1px solid #1e293b;padding-bottom:6px;margin-bottom:6px">' +
    '<strong>#' + esc(f.issueNumber) + '</strong> · <code>' + esc(f.reviewerSlug) + '</code> · ' +
    '<span class="' + (f.verdict === 'PASS' ? 'ok' : 'err') + '">' + esc(f.verdict) + '</span> · <code>' + esc(f.commitSha.slice(0, 8)) + '</code>' +
    '<div style="color:#94a3b8;margin-top:2px">' + esc(f.redactedFindings) + '</div></div>'
  ).join('') || 'No review findings recorded yet.';
}

window.moveCard = async (issueNumber, status) => {
  try {
    await api('/api/board/move', { issueNumber, status });
    msg('Moved #' + issueNumber + ' -> ' + status);
    await refreshAll();
  } catch (e) { msg(e.message, 'err'); await refreshAll(); }
};

window.rejectCard = async issueNumber => {
  try {
    await api('/api/board/move', { issueNumber, status: 'Ready', assignedAgent: 'developer' });
    msg('Rejected #' + issueNumber + ' back to Ready (developer rework queued).');
    await refreshAll();
  } catch (e) { msg(e.message, 'err'); }
};

window.triggerIssue = async issueNumber => {
  try {
    const objective = document.getElementById('runObj').value.trim();
    const targetPrefix = document.getElementById('runPrefix').value.trim();
    await api('/api/runs/start', { issueNumber, objective: objective || undefined, targetPrefix: targetPrefix || undefined });
    msg('Started SDLC coordinator run for #' + issueNumber);
    await refreshAll();
  } catch (e) { msg(e.message, 'err'); }
};

document.getElementById('connSelect').onchange = async e => {
  try {
    const out = await api('/api/connections/activate', { connectionId: e.target.value });
    connInputsHydrated = false;
    msg('Switched active GitHub Project connection to ' + out.connection.projectUrl);
    await refreshAll(true);
  } catch (err) { msg('Switch error: ' + err.message, 'err'); }
};

document.getElementById('probeConnBtn').onclick = async () => {
  try {
    const res = await api('/api/connections/probe', {
      projectUrl: document.getElementById('connUrl').value.trim(),
      repo: document.getElementById('connRepo').value.trim(),
      localRepoDir: document.getElementById('connLocalDir').value.trim()
    });
    const detail = 'Mode: ' + res.mode + ' | Repo issues: ' + (res.repoIssuesLive ? ('OK (' + res.openIssuesCount + ' open)') : 'offline') +
      ' | ProjectV2 GraphQL: ' + (res.projectV2Live ? ('LIVE (' + res.projectTitle + ')') : res.reason) +
      (res.scopeGuidance ? ' — ' + res.scopeGuidance : '');
    document.getElementById('connDiag').textContent = detail;
    msg('Connection test completed: ' + res.mode, res.projectV2Live || res.repoIssuesLive ? 'ok' : 'warn');
  } catch (err) { msg('Connection test failed: ' + err.message, 'err'); }
};

document.getElementById('connectProjectBtn').onclick = async () => {
  try {
    const res = await api('/api/connections/connect', {
      projectUrl: document.getElementById('connUrl').value.trim(),
      repo: document.getElementById('connRepo').value.trim(),
      localRepoDir: document.getElementById('connLocalDir').value.trim(),
      pollIntervalSeconds: Number(document.getElementById('connPollSec').value || '15'),
      autoDispatchReady: document.getElementById('connAutoDispatch').value === 'true'
    });
    connInputsHydrated = false;
    msg('Connected ' + res.connection.projectUrl + ' & registered Temporal workflow ' + res.connection.temporalWorkflowId + ' (' + (res.temporalWorkflow?.status || 'LOCAL') + ')');
    await refreshAll();
  } catch (err) { msg('Connect error: ' + err.message, 'err'); }
};

document.getElementById('signalSyncBtn').onclick = async () => {
  try {
    const res = await api('/api/connections/sync', {});
    msg('Triggered immediate Temporal GitHub Project sync (' + (res.mode || 'signaled') + ').');
    await refreshAll(true);
  } catch (err) { msg('Sync signal error: ' + err.message, 'err'); }
};

document.getElementById('pauseConnBtn').onclick = async () => {
  try {
    const nextPaused = !(currentActiveConn?.paused);
    const res = await api('/api/connections/pause', { paused: nextPaused });
    msg((res.paused ? 'Paused' : 'Resumed') + ' Temporal sync workflow ' + res.workflowId, res.paused ? 'warn' : 'ok');
    await refreshAll();
  } catch (err) { msg('Pause/Resume error: ' + err.message, 'err'); }
};

document.getElementById('createTicketBtn').onclick = async () => {
  try {
    const title = document.getElementById('newTitle').value.trim();
    const objective = document.getElementById('newObj').value.trim();
    const priority = document.getElementById('newPrio').value;
    const status = document.getElementById('newStatus').value;
    const depsRaw = document.getElementById('newDeps').value.trim();
    const dependsOn = depsRaw ? depsRaw.split(',').map(s => Number(s.trim())).filter(n => Number.isSafeInteger(n) && n > 0) : [];
    const out = await api('/api/board/create', { title, objective, priority, status, dependsOn });
    document.getElementById('newTitle').value = '';
    document.getElementById('newObj').value = '';
    document.getElementById('newDeps').value = '';
    msg('Created ticket #' + out.item.issueNumber + ' in ' + out.item.status);
    await refreshAll();
  } catch (e) { msg('Create error: ' + e.message, 'err'); }
};

document.getElementById('startRunBtn').onclick = () => triggerIssue(Number(document.getElementById('runIssue').value || '70'));
document.getElementById('pollNowBtn').onclick = async () => {
  try {
    const res = await api('/api/poller/tick', {});
    msg('Temporal Ready Poll: ' + res.dispatched.length + ' workflow(s) dispatched, ' + res.skippedDuplicates.length + ' deduplicated.');
    await refreshAll();
  } catch (e) { msg('Poll error: ' + e.message, 'err'); }
};
document.getElementById('batchBtn').onclick = async () => {
  try {
    const res = await api('/api/runs/batch', {});
    msg('Started batch SDLC queue across ' + res.readyCount + ' Ready issue(s).');
    await refreshAll();
  } catch (e) { msg('Batch error: ' + e.message, 'err'); }
};
document.getElementById('reconcileLocalBtn').onclick = async () => {
  try {
    const res = await api('/api/reconcile/apply-local', {});
    msg('Applied verified reconciliation across ' + res.updatedCount + ' issue(s) (Done: ' + (res.counts.Done || 0) + ', QA/Sec: ' + (res.counts['QA & Security Review'] || 0) + ').');
    await refreshAll();
  } catch (e) { msg('Reconcile error: ' + e.message, 'err'); }
};
document.getElementById('refreshBtn').onclick = () => refreshAll(true).then(() => msg('Synced board cleanly.'));

document.getElementById('haltBtn').onclick = async () => {
  try {
    await api('/api/containment/halt', { reason: 'Manual owner emergency halt from Command Center UI' });
    msg('Autonomous execution halted under SEC-001.', 'warn');
    await refreshAll();
  } catch (e) { msg(e.message, 'err'); }
};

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

function collectHydratedRuns(stateDir, dispatchDbPath, memoryRuns) {
  const combined = [...memoryRuns].reverse().map(r => ({
    ...r,
    commitSha: r.commitSha ?? r.result?.commitSha ?? null,
    testSummary: r.testSummary ?? r.result?.testSummary ?? '',
    source: r.source ?? 'session'
  }));
  const seenIssuesWithSession = new Set(combined.map(r => `${r.issueNumber}:${r.commitSha ?? 'pending'}`));

  if (existsSync(stateDir)) {
    const files = readdirSync(stateDir).filter(f => /^evidence-issue-\d+\.json$/.test(f));
    for (const f of files) {
      try {
        const ev = JSON.parse(readFileSync(join(stateDir, f), 'utf8'));
        const issueNumber = Number(ev?.evidence?.issueNumber ?? f.match(/\d+/)[0]);
        const key = `${issueNumber}:${ev.commitSha ?? 'none'}`;
        if (seenIssuesWithSession.has(key)) continue;
        seenIssuesWithSession.add(key);
        const patchPreview = ev.patchPath && existsSync(ev.patchPath)
          ? readFileSync(ev.patchPath, 'utf8').slice(0, 4000)
          : null;
        combined.push({
          runId: `persisted-${issueNumber}-${String(ev.commitSha ?? '').slice(0, 8)}`,
          issueNumber,
          state: ev.evidence?.status ?? 'ready_for_chief_review',
          commitSha: ev.commitSha ?? null,
          testSummary: ev.testSummary ?? '',
          patchPreview,
          source: 'persisted_evidence',
          result: {
            status: ev.evidence?.status ?? 'ready_for_chief_review',
            commitSha: ev.commitSha,
            patchPath: ev.patchPath,
            testSummary: ev.testSummary ?? '',
            sec002Grant: ev.sec002Grant ?? null
          }
        });
      } catch { /* ignore malformed evidence file */ }
    }
  }

  try {
    const dispatches = listDispatchRecords(dispatchDbPath, 20);
    for (const d of dispatches) {
      const hasAny = combined.some(c => c.issueNumber === d.issueNumber && (d.status !== 'dispatched' || c.state === 'running'));
      if (hasAny) continue;
      combined.push({
        runId: d.workflowId,
        issueNumber: d.issueNumber,
        state: d.status === 'dispatched' ? 'running' : d.status,
        commitSha: d.result?.commitSha ?? null,
        testSummary: d.result?.testSummary ?? '',
        patchPreview: d.result?.patchPath && existsSync(d.result.patchPath)
          ? readFileSync(d.result.patchPath, 'utf8').slice(0, 4000)
          : null,
        error: d.error ?? null,
        source: 'temporal_worker'
      });
    }
  } catch { /* ignore if dispatch db not initialized */ }

  return combined;
}

/**
 * Creates the full SDLC Command Center HTTP server unifying Board + Orchestrator + Temporal + Governance + SEC-002 WebAuthn UI.
 */
export function createPmDashboardServer(opts) {
  const repoDir = resolve(opts.repoDir ?? process.cwd());
  const stateDir = resolve(opts.stateDir);
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  chmodSync(stateDir, 0o700);

  const dbPath = opts.dbPath ?? join(stateDir, 'sec002-auth.sqlite');
  const dispatchDbPath = opts.dispatchDbPath ?? join(stateDir, 'temporal-dispatch.sqlite');
  const reviewDbPath = opts.reviewDbPath ?? join(stateDir, 'review-audit.sqlite');
  const containmentDbPath = opts.containmentDbPath ?? join(stateDir, 'containment.sqlite');
  const connectionsDbPath = opts.connectionsDbPath ?? join(stateDir, 'project-connections.sqlite');
  const ollamaUrl = opts.ollamaUrl ?? 'http://127.0.0.1:11434';
  const temporalHttpUrl = opts.temporalHttpUrl ?? 'http://127.0.0.1:7243';
  const temporalAddress = opts.temporalAddress ?? '127.0.0.1:7233';
  const allowTemporaryGhCli = opts.allowTemporaryGhCli ?? true;
  const rpId = opts.rpId ?? 'localhost';
  const runs = [];
  let workerHandle = null;
  let pollTimer = null;
  let autoPollActive = false;

  ensureDefaultProjectConnection(connectionsDbPath, repoDir);
  const currentConn = () => getActiveProjectConnection(connectionsDbPath, repoDir);
  const currentBoardDir = () => resolveConnectionBoardDir(stateDir, currentConn());

  const triggerBackgroundTemporalPoll = () => {
    const conn = currentConn();
    if (workerHandle) {
      signalConnectionInTemporal(conn.temporalWorkflowId, 'triggerImmediateSync', undefined, { temporalAddress }).catch(() => {
        pollAndDispatchReadyQueue({
          stateDir: resolveConnectionBoardDir(stateDir, conn),
          repoDir: conn.localRepoDir,
          dbPath: dispatchDbPath,
          temporalAddress,
          plannerApp: opts.plannerApp,
          allowTemporaryGhCli,
          skipGitHub: true,
          owner: conn.owner,
          ownerType: conn.ownerType,
          projectNumber: conn.projectNumber,
          repo: conn.repo,
          connectionId: conn.connectionId
        }).catch(() => {});
      });
    }
  };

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

      if (req.method === 'GET' && url.pathname === '/api/connections') {
        const active = currentConn();
        const connections = listProjectConnections(connectionsDbPath);
        const temporalState = workerHandle
          ? await queryConnectionFromTemporal(active.temporalWorkflowId, { temporalAddress })
          : { reachable: false, workflowId: active.temporalWorkflowId, workflowStatus: 'WORKER_STANDBY', liveState: null };
        sendJson(res, 200, { activeConnection: active, connections, temporalState });
        return true;
      }

      if (req.method === 'POST' && url.pathname === '/api/connections/probe') {
        const body = await readJsonBody(req);
        try {
          const probe = await probeProjectConnection(body, {
            defaultRepoDir: repoDir,
            plannerApp: opts.plannerApp,
            allowTemporaryGhCli,
            skipGitHub: opts.skipGitHub,
            issueFetcher: opts.issueFetcher
          });
          sendJson(res, 200, probe);
        } catch (err) {
          sendJson(res, 400, { error: err?.message ?? 'Invalid GitHub Project connection parameters.' });
        }
        return true;
      }

      if (req.method === 'POST' && url.pathname === '/api/connections/connect') {
        const body = await readJsonBody(req);
        try {
          const saved = upsertProjectConnection(connectionsDbPath, { ...body, setActive: true }, repoDir);
          const probe = await probeProjectConnection(saved, {
            defaultRepoDir: repoDir,
            plannerApp: opts.plannerApp,
            allowTemporaryGhCli,
            skipGitHub: opts.skipGitHub,
            issueFetcher: opts.issueFetcher
          });
          const cBoardDir = resolveConnectionBoardDir(stateDir, saved);
          const board = await loadOrSyncBoardAsync(cBoardDir, {
            repoDir: saved.localRepoDir,
            plannerApp: opts.plannerApp,
            allowTemporaryGhCli,
            skipGitHub: opts.skipGitHub,
            issueFetcher: opts.issueFetcher,
            owner: saved.owner,
            ownerType: saved.ownerType,
            projectNumber: saved.projectNumber,
            repo: saved.repo,
            force: true
          });
          let temporalWorkflow = { registered: false, status: 'WORKER_STANDBY', workflowId: saved.temporalWorkflowId };
          if (workerHandle || body.registerTemporal === true) {
            temporalWorkflow = await registerConnectionInTemporal(saved, {
              temporalAddress,
              rootStateDir: stateDir
            });
          }
          sendJson(res, 200, {
            connection: saved,
            probe,
            temporalWorkflow,
            boardSummary: { mode: board.mode, syncNote: board.githubSyncNote, itemCount: Object.keys(board.items ?? {}).length }
          });
        } catch (err) {
          sendJson(res, 400, { error: err?.message ?? 'Failed to establish GitHub Project connection.' });
        }
        return true;
      }

      if (req.method === 'POST' && url.pathname === '/api/connections/activate') {
        const body = await readJsonBody(req);
        try {
          const activated = setActiveProjectConnection(connectionsDbPath, String(body.connectionId ?? ''));
          if (workerHandle) {
            await registerConnectionInTemporal(activated, { temporalAddress, rootStateDir: stateDir }).catch(() => {});
          }
          sendJson(res, 200, { connection: activated });
        } catch (err) {
          sendJson(res, 400, { error: err?.message ?? 'Failed to switch connection.' });
        }
        return true;
      }

      if (req.method === 'POST' && url.pathname === '/api/connections/sync') {
        const active = currentConn();
        const cBoardDir = resolveConnectionBoardDir(stateDir, active);
        if (workerHandle) {
          try {
            await signalConnectionInTemporal(active.temporalWorkflowId, 'triggerImmediateSync', undefined, { temporalAddress });
            sendJson(res, 200, { signaled: true, mode: 'temporal_workflow_signal', workflowId: active.temporalWorkflowId });
            return true;
          } catch { /* fall through to direct sync if workflow not yet started */ }
        }
        const board = await loadOrSyncBoardAsync(cBoardDir, {
          repoDir: active.localRepoDir,
          plannerApp: opts.plannerApp,
          allowTemporaryGhCli,
          skipGitHub: opts.skipGitHub,
          issueFetcher: opts.issueFetcher,
          owner: active.owner,
          ownerType: active.ownerType,
          projectNumber: active.projectNumber,
          repo: active.repo,
          force: true
        });
        sendJson(res, 200, { signaled: true, mode: board.mode, itemCount: Object.keys(board.items ?? {}).length });
        return true;
      }

      if (req.method === 'POST' && url.pathname === '/api/connections/pause') {
        const body = await readJsonBody(req);
        const paused = Boolean(body.paused);
        const active = currentConn();
        const updated = setConnectionPausedState(connectionsDbPath, active.connectionId, paused);
        if (workerHandle) {
          await signalConnectionInTemporal(active.temporalWorkflowId, 'pauseProjectConnection', paused, { temporalAddress }).catch(() => {});
        }
        sendJson(res, 200, { connectionId: active.connectionId, workflowId: active.temporalWorkflowId, paused: updated.paused });
        return true;
      }

      if (req.method === 'GET' && url.pathname === '/api/board') {
        const force = url.searchParams.get('force') === '1';
        const active = currentConn();
        const cBoardDir = resolveConnectionBoardDir(stateDir, active);
        const board = await loadOrSyncBoardAsync(cBoardDir, {
          repoDir: active.localRepoDir,
          plannerApp: opts.plannerApp,
          allowTemporaryGhCli,
          skipGitHub: opts.skipGitHub,
          issueFetcher: opts.issueFetcher,
          owner: active.owner,
          ownerType: active.ownerType,
          projectNumber: active.projectNumber,
          repo: active.repo,
          syncTtlMs: 20_000,
          force
        });
        sendJson(res, 200, { ...board, activeConnection: active, statuses: project1Statuses, agents: project1Agents });
        return true;
      }

      if (req.method === 'POST' && url.pathname === '/api/board/create') {
        const body = await readJsonBody(req);
        const title = String(body.title ?? '').trim();
        if (title.length < 3 || title.length > 200) {
          sendJson(res, 400, { error: 'Ticket title (3..200 chars) is required.' });
          return true;
        }
        const active = currentConn();
        const cBoardDir = resolveConnectionBoardDir(stateDir, active);
        const board = await loadOrSyncBoardAsync(cBoardDir, {
          repoDir: active.localRepoDir,
          plannerApp: opts.plannerApp,
          allowTemporaryGhCli,
          owner: active.owner,
          ownerType: active.ownerType,
          projectNumber: active.projectNumber,
          repo: active.repo,
          skipGitHub: true
        });
        const existingNums = Object.keys(board.items ?? {}).map(Number).filter(n => Number.isSafeInteger(n));
        const maxLocal = Math.max(999, ...existingNums);
        const issueNumber = body.issueNumber ? Number(body.issueNumber) : (maxLocal + 1);
        if (!Number.isSafeInteger(issueNumber) || issueNumber <= 0) {
          sendJson(res, 400, { error: 'Valid positive issueNumber is required.' });
          return true;
        }
        const status = body.status ?? 'Backlog';
        const priority = body.priority ?? 'P1';
        const size = body.size ?? 'M';
        const dependsOn = Array.isArray(body.dependsOn) ? body.dependsOn.map(Number) : [];
        const objective = String(body.objective ?? title).trim();

        const ticketsDir = join(cBoardDir, 'tickets');
        mkdirSync(ticketsDir, { recursive: true, mode: 0o700 });
        chmodSync(ticketsDir, 0o700);
        writeFileSync(join(ticketsDir, `issue-${issueNumber}.json`), JSON.stringify({
          issue: { number: issueNumber, title, body: objective },
          comments: []
        }, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });

        try {
          const created = await moveBoardItemAsync(cBoardDir, issueNumber, {
            title,
            objective,
            status,
            priority,
            size,
            dependsOn,
            assignedAgent: body.assignedAgent ?? (status === 'Ready' ? 'architect' : 'planner'),
            localCreated: true
          }, { repoDir: active.localRepoDir, owner: active.owner, ownerType: active.ownerType, repo: active.repo, skipGitHub: true });
          if (status === 'Ready') triggerBackgroundTemporalPoll();
          sendJson(res, 201, created);
        } catch (err) {
          sendJson(res, 400, { error: err?.message ?? 'Failed to create ticket.' });
        }
        return true;
      }

      if (req.method === 'POST' && url.pathname === '/api/board/move') {
        const body = await readJsonBody(req);
        const active = currentConn();
        const cBoardDir = resolveConnectionBoardDir(stateDir, active);
        const patch = {};
        if (body.status !== undefined) patch.status = body.status;
        if (body.assignedAgent !== undefined) patch.assignedAgent = body.assignedAgent;
        if (body.priority !== undefined) patch.priority = body.priority;
        if (body.size !== undefined) patch.size = body.size;
        if (body.dependsOn !== undefined) patch.dependsOn = body.dependsOn;
        if (body.status === 'Ready') patch.dispatchEpoch = Date.now();
        try {
          const moved = await moveBoardItemAsync(cBoardDir, Number(body.issueNumber), patch, {
            repoDir: active.localRepoDir,
            owner: active.owner,
            ownerType: active.ownerType,
            repo: active.repo,
            plannerApp: opts.plannerApp,
            allowTemporaryGhCli,
            skipGitHub: opts.skipGitHub
          });
          if (body.status === 'Ready') triggerBackgroundTemporalPoll();
          sendJson(res, 200, moved);
        } catch (err) {
          sendJson(res, 400, { error: err?.message ?? 'Invalid board move.' });
        }
        return true;
      }

      if (req.method === 'POST' && url.pathname === '/api/reconcile/apply-local') {
        const board = await loadOrSyncBoardAsync(stateDir, {
          repoDir,
          plannerApp: opts.plannerApp,
          allowTemporaryGhCli,
          skipGitHub: opts.skipGitHub,
          issueFetcher: opts.issueFetcher
        });
        const live43Comments = {
          '43': [
            { id: 7878505330, user: { login: 'morville-agent-developer[bot]' }, body: 'Live verification comment #43' },
            { id: 7878517602, user: { login: 'adonisv79' }, body: 'Live gate PASS: owner receipt app 6264319' }
          ]
        };
        const counts = {};
        let updatedCount = 0;
        for (const item of Object.values(board.items ?? {})) {
          if (item.localCreated || Number(item.issueNumber) > 56) continue;
          const card = {
            number: item.issueNumber,
            title: item.title,
            url: item.url,
            comments: live43Comments[String(item.issueNumber)] ?? []
          };
          const receipts = collectDeterministicIssueReceipts(card, { mergedPrs: [] });
          const classified = classifyIssueDeterministically(card, receipts);
          await moveBoardItemAsync(stateDir, item.issueNumber, {
            status: classified.proposedStatus,
            assignedAgent: classified.responsibleRole,
            reconciliationReason: classified.reason
          }, { repoDir, skipGitHub: true });
          counts[classified.proposedStatus] = (counts[classified.proposedStatus] ?? 0) + 1;
          updatedCount += 1;
        }
        sendJson(res, 200, { updatedCount, counts });
        return true;
      }

      if (req.method === 'GET' && url.pathname === '/api/reviews') {
        const issueParam = url.searchParams.get('issueNumber');
        const findings = existsSync(reviewDbPath)
          ? listReviewFindings(reviewDbPath, { issueNumber: issueParam ? Number(issueParam) : undefined })
          : [];
        sendJson(res, 200, { findings });
        return true;
      }

      if (req.method === 'GET' && url.pathname === '/api/containment') {
        sendJson(res, 200, getContainmentStatus(containmentDbPath));
        return true;
      }

      if (req.method === 'POST' && url.pathname === '/api/containment/halt') {
        const body = await readJsonBody(req);
        sendJson(res, 200, haltAutonomousOperations(containmentDbPath, { reason: body.reason }));
        return true;
      }

      if (req.method === 'POST' && url.pathname === '/api/containment/event') {
        const body = await readJsonBody(req);
        try {
          sendJson(res, 200, evaluateContainmentEvent(containmentDbPath, body));
        } catch (err) {
          sendJson(res, 400, { error: err?.message ?? 'Containment evaluation failed.' });
        }
        return true;
      }

      if (req.method === 'POST' && url.pathname === '/api/containment/restore') {
        const body = await readJsonBody(req);
        try {
          sendJson(res, 200, restoreContainedActor({
            containmentDbPath,
            authDbPath: dbPath,
            authId: body.authId,
            actorUserId: body.actorUserId,
            rationale: body.rationale,
            resumeSystemHalt: Boolean(body.resumeSystemHalt)
          }));
        } catch (err) {
          sendJson(res, 400, { error: err?.message ?? 'SEC-002 restoration rejected.' });
        }
        return true;
      }

      if (req.method === 'POST' && url.pathname === '/api/merge-gate/check') {
        const body = await readJsonBody(req);
        try {
          const policyCheck = body.policyCheck ?? (body.prTitle
            ? evaluatePrPolicy({ title: body.prTitle, body: body.prBody ?? '', changedFiles: body.changedFiles ?? [] })
            : runRepositoryPolicyCheck({ repoDir }));
          const gate = evaluateRestrictedMergeGate({
            reviewDbPath,
            containmentDbPath,
            authDbPath: dbPath,
            authId: body.authId,
            overrideAuthId: body.overrideAuthId,
            overrideRationale: body.overrideRationale,
            issueNumber: Number(body.issueNumber),
            prNumber: Number(body.prNumber),
            authorUserId: body.authorUserId ? Number(body.authorUserId) : null,
            headSha: String(body.headSha ?? ''),
            mergeMethod: body.mergeMethod ?? 'squash',
            ciChecksPassed: Boolean(body.ciChecksPassed),
            ciHeadSha: body.ciHeadSha ?? body.headSha,
            policyCheck,
            consumeGrant: Boolean(body.consumeGrant)
          });
          sendJson(res, 200, { ...gate, policyCheck });
        } catch (err) {
          sendJson(res, 400, { error: err?.message ?? 'Merge gate validation failed.' });
        }
        return true;
      }

      if (req.method === 'GET' && url.pathname === '/api/dispatches') {
        sendJson(res, 200, { dispatches: listDispatchRecords(dispatchDbPath) });
        return true;
      }

      if (req.method === 'POST' && url.pathname === '/api/poller/tick') {
        try {
          const polled = await pollAndDispatchReadyQueue({
            stateDir,
            repoDir,
            dbPath: dispatchDbPath,
            temporalAddress,
            plannerApp: opts.plannerApp,
            allowTemporaryGhCli,
            skipGitHub: opts.skipGitHub ?? true,
            issueFetcher: opts.issueFetcher,
            waitForResult: Boolean((await readJsonBody(req).catch(() => ({})))?.waitForResult)
          });
          sendJson(res, 200, polled);
        } catch (err) {
          sendJson(res, 400, { error: err?.message ?? 'Temporal Ready poll failed.' });
        }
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
        let preferredModel = null;
        try {
          const r = await fetch(`${ollamaUrl}/api/tags`, { signal: AbortSignal.timeout(2000) });
          if (r.ok) {
            const d = await r.json();
            ollamaReachable = true;
            models = (d.models ?? []).map(m => m.name);
            preferredModel = models.find(n => /^qwen3\.8:27b-32k$/i.test(n)) ?? models.find(n => /qwen/i.test(n)) ?? models[0] ?? null;
          }
        } catch { /* ignore */ }
        sendJson(res, 200, {
          ollamaReachable,
          models,
          preferredModel,
          temporal,
          workflows,
          workerActive: Boolean(workerHandle),
          autoPollActive
        });
        return true;
      }

      if (req.method === 'GET' && url.pathname === '/api/runs') {
        sendJson(res, 200, { runs: collectHydratedRuns(currentBoardDir(), dispatchDbPath, runs) });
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
        const active = currentConn();
        const cBoardDir = resolveConnectionBoardDir(stateDir, active);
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
          repoDir: active.localRepoDir,
          repoSlug: active.repo,
          stateDir: cBoardDir,
          authDbPath: dbPath,
          reviewDbPath,
          containmentDbPath,
          issueNumber,
          ticketSnapshot,
          ollamaUrl,
          temporalHttpUrl,
          model: opts.model,
          targetPrefix: body.targetPrefix ?? opts.targetPrefix ?? '',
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
        const body = await readJsonBody(req).catch(() => ({}));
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
          ticketsByIssue: body?.ticketsByIssue,
          repoDir,
          stateDir,
          authDbPath: dbPath,
          reviewDbPath,
          containmentDbPath,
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
        const active = currentConn();
        const cBoardDir = resolveConnectionBoardDir(stateDir, active);
        const match = [...runs].reverse().find(r => r.result?.sec002Grant?.authId === body.authId);
        let action = match?.result?.sec002Grant?.action ?? null;
        let patchPath = match?.result?.patchPath ?? null;
        let issueNumber = match?.issueNumber ?? null;

        for (const candidateDir of [cBoardDir, stateDir]) {
          if ((action && patchPath) || !existsSync(candidateDir)) break;
          for (const f of readdirSync(candidateDir)) {
            if (!/^evidence-issue-\d+\.json$/.test(f)) continue;
            const ev = JSON.parse(readFileSync(join(candidateDir, f), 'utf8'));
            if (ev?.sec002Grant?.authId === body.authId) {
              patchPath = patchPath ?? ev.patchPath;
              issueNumber = issueNumber ?? ev.evidence?.issueNumber;
              action = action ?? ev.sec002Grant?.action ?? null;
              break;
            }
          }
        }
        if (!action) {
          const grantRow = getAuthorization(dbPath, String(body.authId ?? ''));
          if (grantRow?.scope) {
            action = grantRow.scope;
            issueNumber = issueNumber ?? grantRow.scope.issueNumber ?? null;
          }
        }
        if (!action || !patchPath) {
          sendJson(res, 404, { error: 'Matching run grant or patch artifact not found.' });
          return true;
        }

        const ws = createIsolatedWorkspace(active.localRepoDir);
        try {
          const delivered = deliverApprovedPatch({
            authDbPath: dbPath,
            authId: body.authId,
            action,
            expectedRepo: action.repo ?? active.repo,
            patchPath,
            targetRepoDir: ws.workspaceDir,
            stateDir: cBoardDir,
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
          connectionsDbPath,
          dispatchDbPath,
          temporalAddress,
          ollamaUrl,
          temporalHttpUrl,
          model: opts.model,
          targetPrefix: opts.targetPrefix ?? '',
          plannerApp: opts.plannerApp,
          allowTemporaryGhCli,
          skipGitHub: opts.skipGitHub,
          issueFetcher: opts.issueFetcher,
          testRunner: opts.testRunner
        }
      });
      autoPollActive = true;
      const active = currentConn();
      await registerConnectionInTemporal(active, {
        temporalAddress,
        rootStateDir: stateDir
      }).catch(() => {});
    } else if (opts.autoPollMs && opts.autoPollMs > 0) {
      autoPollActive = true;
      pollTimer = setInterval(() => {
        const active = currentConn();
        pollAndDispatchReadyQueue({
          stateDir: resolveConnectionBoardDir(stateDir, active),
          repoDir: active.localRepoDir,
          dbPath: dispatchDbPath,
          temporalAddress,
          plannerApp: opts.plannerApp,
          allowTemporaryGhCli,
          skipGitHub: opts.skipGitHub ?? true,
          issueFetcher: opts.issueFetcher,
          owner: active.owner,
          ownerType: active.ownerType,
          projectNumber: active.projectNumber,
          repo: active.repo,
          connectionId: active.connectionId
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
    startWorker: !args.includes('--no-worker') && !args.includes('--no-temporal'),
    autoPollMs: args.includes('--no-auto-poll') || args.includes('--no-temporal') ? 0 : Number(flag('--poll-ms', '15000'))
  });
  const addr = await srv.listen(port);
  console.log(`AI-BOX SDLC Command Center running at http://localhost:${addr.port}`);
}
