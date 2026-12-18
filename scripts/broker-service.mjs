// One-shot trusted service entrypoint, installed only into a root-owned directory.
import { generateKeyPairSync } from 'node:crypto';
import { accessSync, constants, lstatSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConnection } from 'node:net';
import { pathToFileURL } from 'node:url';
import { BrokerError, verifyDeveloperInstallation } from './credential-broker.mjs';
import { postAssignedComment, readAssignedDiscussion } from './communication-broker.mjs';

const dummy = 'AI-BOX-BROKER-DEPLOYMENT-DUMMY';
function checkIdentity() {
  if (!process.getuid || process.getuid() === 0) throw new Error('Identity check failed.');
  const groups = new Set(process.getgroups?.() ?? []);
  for (const line of readFileSync('/etc/group', 'utf8').split('\n')) {
    const [name, , gid] = line.split(':');
    if (['sudo', 'wheel', 'docker', 'lxd', 'incus', 'ollama', 'adm'].includes(name) && groups.has(Number(gid)))
      throw new Error('Privileged group detected.');
  }
  let readable = false;
  try { accessSync('/var/lib/systemd/credential.secret', constants.R_OK); readable = true; } catch { /* expected */ }
  if (readable) throw new Error('Host key readable.');
}

function readCredential() {
  const dir = process.env.CREDENTIALS_DIRECTORY;
  if (!dir?.startsWith('/run/credentials/') || !lstatSync(dir).isDirectory()) throw new Error('Service credentials required.');
  const path = join(dir, 'developer-app-key');
  const info = lstatSync(path);
  if (!info.isFile() || info.size < 1 || info.size > 16384) throw new Error('Invalid credential file.');
  return readFileSync(path);
}

/** @param {number} port */
export function probeDenied(port) {
  if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid probe port.');
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    const timer = setTimeout(() => { socket.destroy(); resolve(); }, 2000);
    socket.once('connect', () => { clearTimeout(timer); socket.destroy(); reject(new Error('Forbidden loopback connection succeeded.')); });
    socket.once('error', error => {
      clearTimeout(timer);
      socket.destroy();
      if (error.code === 'EACCES' || error.code === 'EPERM' || error.code === 'ETIMEDOUT') resolve();
      else reject(new Error('Network denial probe inconclusive.'));
    });
  });
}

async function runDummyCommGate() {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const now = Date.now();
  const dir = mkdtempSync(join(tmpdir(), 'pma-comm-gate-'));
  const stateFile = join(dir, 'state.json');
  const dummyToken = 'ghs_DUMMY_COMM_GATE_TOKEN_NOT_REAL';
  const mockReq = async (method, path) => {
    if (path === '/app') return { id: 6264319, slug: 'morville-agent-developer', owner: { login: 'Morville-Studios', type: 'Organization' } };
    if (path === '/repos/Morville-Studios/project-manager-agent/installation')
      return { id: 194305360, app_id: 6264319, account: { login: 'Morville-Studios', type: 'Organization' }, repository_selection: 'selected', suspended_at: null };
    if (path === '/app/installations/194305360/access_tokens')
      return { token: dummyToken, expires_at: new Date(now + 3600_000).toISOString(), permissions: { pull_requests: 'write', metadata: 'read' } };
    if (path === '/installation/repositories?per_page=2')
      return { total_count: 1, repositories: [{ id: 1499961954, full_name: 'Morville-Studios/project-manager-agent' }] };
    if (method === 'POST' && path === '/repos/Morville-Studios/project-manager-agent/issues/41/comments')
      return { id: 9001 };
    if (method === 'DELETE' && path === '/installation/token') return null;
    throw new Error('Unexpected mock path');
  };
  try {
    let rejected = false;
    try {
      await readAssignedDiscussion(pem, { caller: { role: 'developer' }, assignment: { issueNumber: 41, assignedAgent: 'qa' } }, mockReq, now);
    } catch (e) { rejected = e instanceof BrokerError; }
    if (!rejected) throw new Error('Unassigned caller was not rejected.');

    rejected = false;
    try {
      await postAssignedComment(pem, {
        caller: { role: 'developer' }, assignment: { issueNumber: 41, assignedAgent: 'developer' },
        body: 'Leak ' + dummyToken, idempotencyKey: 'gate-secret-1', stateFile
      }, mockReq, now);
    } catch (e) { rejected = e instanceof BrokerError; }
    if (!rejected) throw new Error('Secret pattern was not rejected.');

    const posted = await postAssignedComment(pem, {
      caller: { role: 'developer' }, assignment: { issueNumber: 41, assignedAgent: 'developer' },
      pinnedIssues: [41], body: 'Dummy gate verification.', idempotencyKey: 'gate-post-1', stateFile
    }, mockReq, now);
    if (posted.commentId !== 9001 || !posted.tokenRevoked || posted.replayed) throw new Error('Unexpected post gate result.');

    const replay = await postAssignedComment(pem, {
      caller: { role: 'developer' }, assignment: { issueNumber: 41, assignedAgent: 'developer' },
      pinnedIssues: [41], body: 'Dummy gate verification.', idempotencyKey: 'gate-post-1', stateFile
    }, mockReq, now);
    if (!replay.replayed || replay.commentId !== 9001) throw new Error('Idempotent replay check failed.');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  const [mode, port, ...extra] = process.argv.slice(2);
  if (extra.length || (mode !== '--self-test' && mode !== '--self-test-comm' && mode !== '--verify-read-only') ||
      (mode !== '--self-test' && port !== undefined))
    throw new Error('Invalid service mode.');
  checkIdentity();
  const key = readCredential();
  try {
    if (mode === '--self-test') {
      if (!key.equals(Buffer.from(dummy))) throw new Error('Wrong dummy credential.');
      await probeDenied(Number(port));
      console.log('PASS: Broker Node service identity, dummy credential, host-key denial and unrelated loopback denial.');
    } else if (mode === '--self-test-comm') {
      if (!key.equals(Buffer.from(dummy))) throw new Error('Wrong dummy credential.');
      await runDummyCommGate();
      console.log('PASS: Communication broker dummy gate (identity, assignment binding, secret rejection, idempotency, mock token revocation).');
    } else {
      if (key.equals(Buffer.from(dummy))) throw new Error('Real verification cannot use dummy credential.');
      const receipt = await verifyDeveloperInstallation(key);
      console.log('PASS: Developer App read-only verification; sanitized receipt: ' + JSON.stringify(receipt));
    }
  } finally { key.fill(0); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    // Only the broker's deliberately sanitized errors may be shown.
    console.error('Broker service stopped: ' + (error instanceof BrokerError ? error.message : 'Identity, credential, network or runtime validation failed.'));
    process.exitCode = 1;
  });
}
