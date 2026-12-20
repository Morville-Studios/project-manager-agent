// Self-hosted SEC-002 WebAuthn passkey authorization HTTP server & UI (issue #37, #54).
// Zero paid dependencies; uses Node HTTP server + node:sqlite sec002-auth-core + webauthn-cbor.
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  approveAuthorization,
  AuthError,
  consumeAuthorization,
  enrollOwnerCredential,
  getAuthorization,
  listAuditEvents,
  listAuthorizations,
  listCredentials,
  proposeAuthorization,
  revokeOwnerCredential
} from './sec002-auth-core.mjs';
import { verifyAssertionPayload, verifyRegistrationAttestation, WebAuthnParseError } from './webauthn-cbor.mjs';

const maxBodyBytes = 65_536;

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(body);
}

function sendHtml(res, status, html) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY'
  });
  res.end(html);
}

function readJsonBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    let total = 0;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > maxBodyBytes) {
        rejectBody(new Error('Request body exceeds 64KB limit.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (total === 0) { resolveBody({}); return; }
      try {
        resolveBody(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        rejectBody(new Error('Invalid JSON request body.'));
      }
    });
    req.on('error', rejectBody);
  });
}

function renderApprovalHtml(rpName, rpId) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>AI-BOX SEC-002 Owner Passkey Approval</title>
<style>
  :root { color-scheme: dark; font-family: system-ui, -apple-system, sans-serif; }
  body { max-width: 820px; margin: 24px auto; padding: 0 16px; background: #0f172a; color: #e2e8f0; }
  .card { background: #1e293b; border: 1px solid #334155; border-radius: 10px; padding: 16px; margin-bottom: 16px; }
  button { background: #2563eb; color: #fff; border: 0; border-radius: 6px; padding: 10px 14px; font-weight: 600; cursor: pointer; }
  button.danger { background: #dc2626; }
  button.secondary { background: #475569; }
  pre { background: #020617; padding: 10px; border-radius: 6px; overflow-x: auto; font-size: 12px; }
  .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 12px; background: #334155; }
  .ok { color: #4ade80; } .err { color: #f87171; }
</style>
</head>
<body>
<h1>AI-BOX SEC-002 Owner Authorization</h1>
<p>RP: <code>${rpName.replace(/[<>&"]/g, '')}</code> (<code>${rpId.replace(/[<>&"]/g, '')}</code>)</p>
<div id="status" class="card">Loading...</div>
<div class="card">
  <h2>Owner Passkeys</h2>
  <button id="enrollBtn">Enroll This Device Passkey</button>
  <div id="creds"></div>
</div>
<div class="card">
  <h2>Pending Authorization Grants</h2>
  <div id="grants"></div>
</div>
<script>
const b64uToBuf = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const bufToB64u = b => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
const esc = s => String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const setMsg = (msg, ok = true) => { const el = document.getElementById('status'); el.textContent = msg; el.className = 'card ' + (ok ? 'ok' : 'err'); };

async function api(path, body) {
  const res = await fetch(path, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : undefined);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Request failed');
  return data;
}

async function refresh() {
  const [cRes, rRes] = await Promise.all([api('/api/credentials'), api('/api/requests')]);
  document.getElementById('creds').innerHTML = (cRes.credentials || []).map(c =>
    '<p><code>' + esc(c.credentialId.slice(0, 20)) + '...</code> <span class="badge">' + esc(c.status) + '</span> count=' + esc(c.signCount) +
    (c.status === 'active' ? ' <button class="danger" onclick="revokeCred(\\'' + esc(c.credentialId) + '\\')">Revoke</button>' : '') + '</p>'
  ).join('') || '<p>No passkeys enrolled yet.</p>';

  document.getElementById('grants').innerHTML = (rRes.requests || []).map(g =>
    '<div class="card"><strong>' + esc(g.authId) + '</strong> <span class="badge">' + esc(g.status) + '</span><br>' +
    'Action Hash: <code>' + esc(g.actionHash) + '</code><pre>' + esc(JSON.stringify(g.scope, null, 2)) + '</pre>' +
    (g.status === 'pending' ? '<button onclick="approveGrant(\\'' + esc(g.authId) + '\\')">Approve with Passkey</button>' : '') +
    '</div>'
  ).join('') || '<p>No authorization grants recorded.</p>';
}

document.getElementById('enrollBtn').onclick = async () => {
  try {
    const opts = await api('/api/enroll/options', {});
    const pubKey = {
      ...opts,
      challenge: b64uToBuf(opts.challenge),
      user: { ...opts.user, id: b64uToBuf(opts.user.id) }
    };
    const cred = await navigator.credentials.create({ publicKey: pubKey });
    await api('/api/enroll/verify', {
      enrollmentId: opts.enrollmentId,
      id: cred.id,
      rawId: bufToB64u(cred.rawId),
      response: {
        clientDataJSON: bufToB64u(cred.response.clientDataJSON),
        attestationObject: bufToB64u(cred.response.attestationObject)
      }
    });
    setMsg('Owner passkey enrolled cleanly.');
    await refresh();
  } catch (e) { setMsg('Enrollment failed: ' + e.message, false); }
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
      response: {
        clientDataJSON: bufToB64u(cred.response.clientDataJSON),
        authenticatorData: bufToB64u(cred.response.authenticatorData),
        signature: bufToB64u(cred.response.signature)
      }
    });
    setMsg('Approved grant ' + authId + ' with UV=1 passkey signature.');
    await refresh();
  } catch (e) { setMsg('Approval failed: ' + e.message, false); }
};

window.revokeCred = async credentialId => {
  try {
    await api('/api/credentials/revoke', { credentialId });
    setMsg('Revoked credential and invalidated open grants.');
    await refresh();
  } catch (e) { setMsg('Revoke failed: ' + e.message, false); }
};

refresh().then(() => setMsg('SEC-002 server ready.')).catch(e => setMsg(e.message, false));
</script>
</body>
</html>`;
}

/**
 * Starts the SEC-002 passkey authorization server backed by sec002-auth-core SQLite storage.
 * @param {{ dbPath: string, rpId?: string, rpName?: string, expectedOrigin?: string, host?: string, port?: number }} opts
 */
export function createSec002AuthServer(opts) {
  const dbPath = resolve(opts.dbPath);
  const rpId = opts.rpId ?? 'localhost';
  const rpName = opts.rpName ?? 'AI-BOX Project Manager';
  const host = opts.host ?? '127.0.0.1';
  const pendingEnrollments = new Map();
  const explicitOrigin = opts.expectedOrigin ?? null;
  let listenPort = opts.port ?? 0;

  const isAllowedLoopbackOrigin = origin =>
    origin === `http://localhost:${listenPort}` || origin === `http://127.0.0.1:${listenPort}`;

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://' + (req.headers.host ?? host));
      const reqOrigin = req.headers.origin;
      const actualOrigin = explicitOrigin ?? (reqOrigin && isAllowedLoopbackOrigin(reqOrigin)
        ? reqOrigin
        : `http://${req.headers.host?.startsWith('127.0.0.1:') ? '127.0.0.1' : rpId}:${listenPort}`);

      if (req.method === 'POST' && reqOrigin) {
        const originOk = explicitOrigin ? reqOrigin === explicitOrigin : isAllowedLoopbackOrigin(reqOrigin);
        if (!originOk) return sendJson(res, 403, { error: 'Cross-origin POST rejected.' });
      }

      if (opts.customHandler) {
        const handled = await opts.customHandler(req, res, { url, sendJson, sendHtml, readJsonBody, actualOrigin });
        if (handled) return;
      }

      if (req.method === 'GET' && url.pathname === '/') {
        return sendHtml(res, 200, renderApprovalHtml(rpName, rpId));
      }
      if (req.method === 'GET' && url.pathname === '/api/status') {
        const creds = listCredentials(dbPath).filter(c => c.status === 'active').length;
        const pending = listAuthorizations(dbPath, { status: 'pending' }).length;
        const audit = listAuditEvents(dbPath, 10);
        return sendJson(res, 200, { ok: true, rpId, origin: actualOrigin, activeCredentials: creds, pendingGrants: pending, recentAudit: audit });
      }
      if (req.method === 'GET' && url.pathname === '/api/credentials') {
        return sendJson(res, 200, { credentials: listCredentials(dbPath) });
      }
      if (req.method === 'GET' && url.pathname === '/api/requests') {
        const status = url.searchParams.get('status') ?? undefined;
        return sendJson(res, 200, { requests: listAuthorizations(dbPath, { status }) });
      }

      if (req.method === 'POST' && url.pathname === '/api/enroll/options') {
        const now = Date.now();
        for (const [k, v] of pendingEnrollments.entries()) if (v.expiresAt <= now) pendingEnrollments.delete(k);
        const enrollmentId = randomBytes(16).toString('base64url');
        const challenge = randomBytes(32).toString('base64url');
        pendingEnrollments.set(enrollmentId, { challenge, expiresAt: now + 300_000 });
        return sendJson(res, 200, {
          enrollmentId,
          rp: { id: rpId, name: rpName },
          user: { id: Buffer.from('owner-adonisv79').toString('base64url'), name: 'owner@ai-box', displayName: 'AI-BOX Owner' },
          challenge,
          pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -8 }],
          authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
          timeout: 120_000
        });
      }

      if (req.method === 'POST' && url.pathname === '/api/enroll/verify') {
        const body = await readJsonBody(req);
        const entry = pendingEnrollments.get(body.enrollmentId);
        pendingEnrollments.delete(body.enrollmentId);
        if (!entry || entry.expiresAt <= Date.now()) return sendJson(res, 400, { error: 'Enrollment challenge expired or missing.' });
        const parsed = verifyRegistrationAttestation({
          clientDataJSONBase64Url: body.response?.clientDataJSON,
          attestationObjectBase64Url: body.response?.attestationObject,
          expectedChallenge: entry.challenge,
          expectedOrigin: actualOrigin,
          expectedRpId: rpId
        });
        const enrolled = enrollOwnerCredential(dbPath, parsed);
        return sendJson(res, 200, enrolled);
      }

      if (req.method === 'POST' && url.pathname === '/api/authorize/request') {
        const body = await readJsonBody(req);
        const created = proposeAuthorization(dbPath, {
          authId: body.authId,
          action: body.action,
          ttlMs: body.ttlMs
        });
        return sendJson(res, 201, created);
      }

      if (req.method === 'POST' && url.pathname === '/api/authorize/options') {
        const body = await readJsonBody(req);
        const grant = getAuthorization(dbPath, body.authId);
        if (!grant || grant.status !== 'pending' || grant.expiresAt <= Date.now())
          return sendJson(res, 404, { error: 'Pending authorization grant not found or expired.' });
        const allowCredentials = listCredentials(dbPath).filter(c => c.status === 'active').map(c => c.credentialId);
        return sendJson(res, 200, { authId: grant.authId, challenge: grant.challenge, rpId, actionHash: grant.actionHash, allowCredentials });
      }

      if (req.method === 'POST' && url.pathname === '/api/authorize/verify') {
        const body = await readJsonBody(req);
        const parsed = verifyAssertionPayload({
          clientDataJSONBase64Url: body.response?.clientDataJSON,
          authenticatorDataBase64Url: body.response?.authenticatorData,
          expectedOrigin: actualOrigin,
          expectedRpId: rpId
        });
        const result = approveAuthorization(dbPath, {
          authId: body.authId,
          credentialId: body.credentialId,
          clientDataChallenge: parsed.clientDataChallenge,
          userVerified: parsed.userVerified,
          signCount: parsed.signCount,
          signedData: parsed.signedData,
          signatureBase64Url: body.response?.signature,
          expectedRpId: rpId,
          actualRpId: parsed.actualRpId,
          expectedOrigin: actualOrigin,
          actualOrigin: parsed.actualOrigin
        });
        return sendJson(res, 200, result);
      }

      if (req.method === 'POST' && url.pathname === '/api/authorize/consume') {
        const body = await readJsonBody(req);
        const consumed = consumeAuthorization(dbPath, { authId: body.authId, action: body.action, callerId: body.callerId });
        return sendJson(res, 200, consumed);
      }

      if (req.method === 'POST' && url.pathname === '/api/credentials/revoke') {
        const body = await readJsonBody(req);
        const revoked = revokeOwnerCredential(dbPath, { credentialId: body.credentialId });
        return sendJson(res, 200, revoked);
      }

      return sendJson(res, 404, { error: 'Not found.' });
    } catch (error) {
      const status = (error instanceof AuthError || error instanceof WebAuthnParseError) ? 400 : 500;
      return sendJson(res, status, { error: error?.message ?? 'Internal server error.' });
    }
  });

  return {
    server,
    listen(port = opts.port ?? 0) {
      return new Promise(resolveListen => {
        server.listen(port, host, () => {
          const addr = server.address();
          if (addr && typeof addr !== 'string') listenPort = addr.port;
          resolveListen(addr);
        });
      });
    },
    close() {
      return new Promise(resolveClose => server.close(() => resolveClose()));
    }
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const defaultDir = join(homedir(), '.local', 'state', 'project-manager-agent');
  mkdirSync(defaultDir, { recursive: true, mode: 0o700 });
  chmodSync(defaultDir, 0o700);
  const args = process.argv.slice(2);
  const flag = (name, def) => {
    const idx = args.indexOf(name);
    return idx >= 0 && args[idx + 1] ? args[idx + 1] : def;
  };
  const dbPath = flag('--db', join(defaultDir, 'sec002-auth.sqlite'));
  const port = Number(flag('--port', '8787'));
  const rpId = flag('--rp-id', 'localhost');
  const expectedOrigin = flag('--origin', '');
  const srv = createSec002AuthServer({ dbPath, rpId, expectedOrigin: expectedOrigin || undefined });
  const addr = await srv.listen(port);
  console.log(`SEC-002 WebAuthn Approval UI listening at http://${rpId === 'localhost' ? 'localhost' : '127.0.0.1'}:${addr.port} (bound=${addr.address}:${addr.port}, rpId=${rpId}, db=${dbPath})`);
}
