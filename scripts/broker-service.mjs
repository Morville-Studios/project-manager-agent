// One-shot trusted service entrypoint, installed only into a root-owned directory.
import { generateKeyPairSync } from 'node:crypto';
import { accessSync, constants, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { createConnection } from 'node:net';
import { pathToFileURL } from 'node:url';
import { BrokerError, verifyDeveloperInstallation } from './credential-broker.mjs';
import { liveCommentGateConfig, postAssignedComment, readAssignedDiscussion, recoverGate43AfterHttp403, recoverLeaseAndRetryExhausted43, summarizeBrokerStateText } from './communication-broker.mjs';
import { readDeveloperTicket, reportDeveloperInstruction, trustedArchitectIdentity } from './developer-comm.mjs';
import { plannerBrokerConfig, readProject1ViaPlannerApp } from './planner-broker.mjs';

function assertCleanEnvironment() {
  for (const name of ['NODE_OPTIONS', 'NODE_PATH', 'LD_PRELOAD', 'LD_LIBRARY_PATH', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
    if (process.env[name] !== undefined) throw new Error('Forbidden runtime environment variable detected.');
  }
}

function resolveProtectedStateFile(mode) {
  const dir = process.env.STATE_DIRECTORY;
  if (!dir) throw new Error('Protected service state directory required.');
  const expected = mode === '--self-test-comm'
    ? ['/var/lib/private/project-manager-agent-broker-dummy', '/var/lib/project-manager-agent-broker-dummy']
    : ['/var/lib/private/project-manager-agent-broker', '/var/lib/project-manager-agent-broker'];
  const resolved = realpathSync(dir);
  if (!expected.includes(resolved))
    throw new Error('Unexpected service state directory path.');
  const info = lstatSync(resolved);
  if (!info.isDirectory() || (info.mode & 0o077) !== 0 || info.uid !== process.getuid())
    throw new Error('Protected state directory ownership or permissions invalid.');
  return join(resolved, 'comm-state.json');
}

function buildTrustedServicePolicy(pinnedIssues, stateFile, now = Date.now()) {
  return Object.freeze({
    callerRole: 'developer',
    expectedAssignedAgent: 'developer',
    pinnedIssues: Object.freeze([...pinnedIssues]),
    stateFile,
    cooldownMs: 30_000,
    now
  });
}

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

function readCredential(credName = 'developer-app-key') {
  const dir = process.env.CREDENTIALS_DIRECTORY;
  if (!dir?.startsWith('/run/credentials/') || !lstatSync(dir).isDirectory()) throw new Error('Service credentials required.');
  const path = join(dir, credName);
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

export async function runDummyCommGate(stateFile) {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const now = Date.now();
  const dummyToken = 'ghs_DUMMY_COMM_GATE_TOKEN_NOT_REAL';
  let mintCount = 0;
  let revokeCount = 0;

  let priorPosted = false;
  try {
    const existing = JSON.parse(readFileSync(stateFile, 'utf8'));
    priorPosted = existing?.claims?.['gate-post-1']?.status === 'posted';
  } catch { /* first run */ }

  const mockReq = async (method, path, _cred, body) => {
    if (path === '/app') return { id: 6264319, slug: 'morville-agent-developer', owner: { login: 'Morville-Studios', type: 'Organization' } };
    if (path === '/repos/Morville-Studios/project-manager-agent/installation')
      return { id: 194305360, app_id: 6264319, account: { login: 'Morville-Studios', type: 'Organization' }, repository_selection: 'selected', suspended_at: null };
    if (path === '/app/installations/194305360/access_tokens') {
      mintCount++;
      const perms = body?.permissions?.issues === 'write'
        ? { issues: 'write', metadata: 'read' }
        : { issues: 'read', metadata: 'read' };
      return { token: dummyToken, expires_at: new Date(now + 3600_000).toISOString(), permissions: perms };
    }
    if (path === '/installation/repositories?per_page=2')
      return { total_count: 1, repositories: [{ id: 1499961954, full_name: 'Morville-Studios/project-manager-agent' }] };
    if (method === 'GET' && path === '/repos/Morville-Studios/project-manager-agent/issues/41')
      return { number: 41, state: 'open', title: 'Dummy gate issue', body: 'Untrusted text', user: { login: 'adonisv79' } };
    if (method === 'GET' && path === '/repos/Morville-Studios/project-manager-agent/issues/41/comments?per_page=50&page=1')
      return [{ id: 101, user: { id: 123456, login: 'adonisv79' }, created_at: '2026-12-18T12:00:00Z', body: 'Dummy comment ARCH-51-01' }];
    if (method === 'POST' && path === '/repos/Morville-Studios/project-manager-agent/issues/41/comments')
      return { id: 9001, user: { id: 370236166, login: 'morville-agent-developer[bot]', type: 'Bot' } };
    if (method === 'DELETE' && path === '/installation/token') {
      revokeCount++;
      return null;
    }
    throw new Error('Unexpected mock path');
  };

  const trustedPolicy = {
    ...buildTrustedServicePolicy([41], stateFile, now),
    pinnedInstruction: {
      instructionId: 'ARCH-51-01',
      commentId: 101,
      expectedAuthorId: 123456,
      expectedAuthorLogin: 'adonisv79',
      revision: 1,
      superseded: false
    }
  };

  // 1. Negative: forged/mismatched assignment rejected without minting.
  let rejected = false;
  try {
    await readAssignedDiscussion(pem, { ...trustedPolicy, expectedAssignedAgent: 'qa' }, { issueNumber: 41 }, mockReq);
  } catch (e) { rejected = e instanceof BrokerError; }
  if (!rejected || mintCount !== 0) throw new Error('Unassigned caller was not rejected before minting.');

  // 2. Positive: bounded read of pinned/assigned discussion + verified architect instruction + token revocation.
  const readRes = await readDeveloperTicket(pem, trustedPolicy, { issueNumber: 41 }, mockReq);
  if (!readRes.untrustedData || readRes.comments.length !== 1 || !readRes.tokenRevoked || !readRes.trustedInstructionMatch.verified)
    throw new Error('Positive discussion read gate failed.');

  // 3. Negative: secret pattern rejected without minting.
  rejected = false;
  try {
    await postAssignedComment(pem, trustedPolicy, {
      issueNumber: 41, body: 'Leak ' + dummyToken, idempotencyKey: 'gate-secret-1'
    }, mockReq);
  } catch (e) { rejected = e instanceof BrokerError; }
  if (!rejected || mintCount !== 1) throw new Error('Secret pattern was not rejected before minting.');

  // 4. Positive: attributable comment (or restart replay) + token revocation.
  const posted = await postAssignedComment(pem, trustedPolicy, {
    issueNumber: 41, body: 'Dummy gate verification.', idempotencyKey: 'gate-post-1'
  }, mockReq);
  if (posted.commentId !== 9001 || !posted.tokenRevoked || posted.replayed !== priorPosted)
    throw new Error('Unexpected post/restart gate result.');

  // 5. Positive: in-process idempotent replay skips GitHub mint/post/revoke.
  const replay = await postAssignedComment(pem, { ...trustedPolicy, now: now + 1000 }, {
    issueNumber: 41, body: 'Dummy gate verification.', idempotencyKey: 'gate-post-1'
  }, mockReq);
  if (!replay.replayed || replay.commentId !== 9001) throw new Error('Idempotent replay check failed.');

  // 6. Positive: reusable instruction ack + completed (or restart replay + post-completion guard).
  if (!priorPosted) {
    const ackRes = await reportDeveloperInstruction(pem, { ...trustedPolicy, now: now + 40_000 }, {
      issueNumber: 41, instructionId: 'ARCH-51-01', revision: 1, kind: 'ack', summary: 'Dummy ack.'
    }, mockReq);
    if (ackRes.commentId !== 9001 || ackRes.replayed !== false || !ackRes.tokenRevoked)
      throw new Error('Instruction ack dummy gate failed.');
  } else {
    let blockedAck = false;
    try {
      await reportDeveloperInstruction(pem, { ...trustedPolicy, now: now + 40_000 }, {
        issueNumber: 41, instructionId: 'ARCH-51-01', revision: 1, kind: 'ack', summary: 'Dummy ack.'
      }, mockReq);
    } catch (e) { blockedAck = e instanceof BrokerError; }
    if (!blockedAck) throw new Error('Restart post-completion ack was not rejected.');
  }

  const compRes = await reportDeveloperInstruction(pem, { ...trustedPolicy, now: now + 80_000 }, {
    issueNumber: 41, instructionId: 'ARCH-51-01', revision: 1, kind: 'completed',
    commit: '1234567', pr: '#52', tests: 'dummy pass'
  }, mockReq);
  if (compRes.commentId !== 9001 || compRes.replayed !== priorPosted || !compRes.tokenRevoked)
    throw new Error('Instruction completed dummy gate failed.');

  rejected = false;
  try {
    await reportDeveloperInstruction(pem, { ...trustedPolicy, now: now + 120_000 }, {
      issueNumber: 41, instructionId: 'ARCH-51-01', revision: 1, kind: 'ack'
    }, mockReq);
  } catch (e) { rejected = e instanceof BrokerError; }
  if (!rejected) throw new Error('Post-completion ack was not rejected.');

  rejected = false;
  try {
    await reportDeveloperInstruction(pem, {
      ...trustedPolicy,
      pinnedInstruction: { ...trustedPolicy.pinnedInstruction, superseded: true },
      now: now + 120_000
    }, { issueNumber: 41, instructionId: 'ARCH-51-01', revision: 1, kind: 'completed', commit: '1234567', pr: '#52', tests: 'ok' }, mockReq);
  } catch (e) { rejected = e instanceof BrokerError; }
  if (!rejected) throw new Error('Superseded instruction was not rejected.');

  const expectedMints = priorPosted ? 1 : 4;
  if (mintCount !== expectedMints || revokeCount !== expectedMints)
    throw new Error('Unexpected mock mint/revoke count: ' + mintCount + '/' + revokeCount);
}

async function main() {
  const [mode, port, ...extra] = process.argv.slice(2);
  if (extra.length ||
      (mode !== '--self-test' && mode !== '--self-test-comm' && mode !== '--verify-read-only' &&
       mode !== '--verify-planner-read-only' &&
       mode !== '--verify-comment' && mode !== '--recover-comment-43' && mode !== '--recover-lease-43' &&
       mode !== '--ticket-comm' && mode !== '--inspect-state') ||
      (mode !== '--self-test' && port !== undefined))
    throw new Error('Invalid service mode.');
  checkIdentity();
  assertCleanEnvironment();
  if (mode === '--inspect-state') {
    const dir = process.env.CREDENTIALS_DIRECTORY;
    if (!dir?.startsWith('/run/credentials/') || !lstatSync(dir).isDirectory())
      throw new Error('Read-only state credential required.');
    const statePath = join(dir, 'broker-state');
    const info = lstatSync(statePath);
    if (!info.isFile() || info.size > 262144) throw new Error('Invalid state credential size.');
    const summary = summarizeBrokerStateText(readFileSync(statePath, 'utf8'));
    console.log('PASS: Categorical broker state summary: ' + JSON.stringify(summary));
    return;
  }
  const key = readCredential(mode === '--verify-planner-read-only' ? 'planner-app-key' : 'developer-app-key');
  try {
    if (mode === '--self-test') {
      if (!key.equals(Buffer.from(dummy))) throw new Error('Wrong dummy credential.');
      await probeDenied(Number(port));
      console.log('PASS: Broker Node service identity, dummy credential, host-key denial and unrelated loopback denial.');
    } else if (mode === '--self-test-comm') {
      if (!key.equals(Buffer.from(dummy))) throw new Error('Wrong dummy credential.');
      const stateFile = resolveProtectedStateFile(mode);
      await runDummyCommGate(stateFile);
      console.log('PASS: Communication broker dummy gate (identity, StateDirectory, assignment binding, secret rejection, idempotency/restart, mock token revocation).');
    } else if (mode === '--verify-read-only') {
      if (key.equals(Buffer.from(dummy))) throw new Error('Real verification cannot use dummy credential.');
      const receipt = await verifyDeveloperInstallation(key);
      console.log('PASS: Developer App read-only verification; sanitized receipt: ' + JSON.stringify(receipt));
    } else if (mode === '--verify-planner-read-only') {
      if (key.equals(Buffer.from(dummy))) throw new Error('Real Planner verification cannot use dummy credential.');
      const res = await readProject1ViaPlannerApp(key, {
        appId: plannerBrokerConfig.appId,
        appSlug: plannerBrokerConfig.appSlug
      });
      console.log('PASS: Planner App Project #1 read-only verification; sanitized count: ' + (res.project?.items?.nodes?.length ?? 0));
    } else if (mode === '--recover-comment-43') {
      if (key.equals(Buffer.from(dummy))) throw new Error('Real recovery cannot use dummy credential.');
      const stateFile = resolveProtectedStateFile(mode);
      const trustedPolicy = buildTrustedServicePolicy([liveCommentGateConfig.issueNumber], stateFile);
      const receipt = await recoverGate43AfterHttp403(key, trustedPolicy, { ownerAttestedDefinitive403: true });
      console.log('PASS: Owner-operated #43 403 recovery; sanitized receipt: ' + JSON.stringify(receipt));
    } else if (mode === '--recover-lease-43') {
      if (key.equals(Buffer.from(dummy))) throw new Error('Real recovery cannot use dummy credential.');
      const exitAt = Number(process.env.OWNER_CONFIRMED_SERVICE_EXIT_MS);
      if (!Number.isSafeInteger(exitAt) || exitAt <= 0) throw new Error('Trusted service exit timestamp required.');
      const stateFile = resolveProtectedStateFile(mode);
      const trustedPolicy = buildTrustedServicePolicy([liveCommentGateConfig.issueNumber], stateFile);
      const receipt = await recoverLeaseAndRetryExhausted43(key, trustedPolicy, {
        ownerAttestedPermissionAccepted: true,
        ownerConfirmedServiceExitAt: exitAt
      });
      console.log('PASS: Owner-operated #43 lease recovery; sanitized receipt: ' + JSON.stringify(receipt));
    } else if (mode === '--ticket-comm') {
      if (key.equals(Buffer.from(dummy))) throw new Error('Real ticket communication cannot use dummy credential.');
      const action = process.env.TICKET_ACTION;
      const issueNumber = Number(process.env.TICKET_ISSUE);
      const instructionId = process.env.TICKET_INSTRUCTION ?? '';
      const commentId = Number(process.env.TICKET_COMMENT_ID);
      const revision = Number(process.env.TICKET_REVISION ?? '1');
      if (!Number.isSafeInteger(issueNumber) || issueNumber <= 0 || !Number.isSafeInteger(commentId) || commentId <= 0)
        throw new Error('Valid TICKET_ISSUE and TICKET_COMMENT_ID required.');
      const stateFile = resolveProtectedStateFile(mode);
      const trustedPolicy = Object.freeze({
        ...buildTrustedServicePolicy([issueNumber], stateFile),
        pinnedInstruction: Object.freeze({
          instructionId,
          commentId,
          expectedAuthorId: trustedArchitectIdentity.authorId,
          expectedAuthorLogin: trustedArchitectIdentity.authorLogin,
          revision,
          superseded: false
        })
      });
      if (action === 'read') {
        const res = await readDeveloperTicket(key, trustedPolicy, { issueNumber });
        console.log('PASS: Ticket read verified; sanitized receipt: ' + JSON.stringify({
          issueNumber: res.issue.number,
          untrustedData: res.untrustedData,
          trustedInstructionMatch: res.trustedInstructionMatch,
          untrustedMentions: res.untrustedMentions,
          commentsCount: res.comments.length,
          tokenRevoked: res.tokenRevoked
        }));
      } else {
        const receipt = await reportDeveloperInstruction(key, trustedPolicy, {
          issueNumber,
          instructionId,
          revision,
          kind: action,
          verifyBeforeReport: true,
          summary: process.env.TICKET_SUMMARY,
          commit: process.env.TICKET_COMMIT,
          pr: process.env.TICKET_PR,
          tests: process.env.TICKET_TESTS,
          reason: process.env.TICKET_REASON
        });
        console.log('PASS: Ticket report verified; sanitized receipt: ' + JSON.stringify(receipt));
      }
    } else {
      if (key.equals(Buffer.from(dummy))) throw new Error('Real verification cannot use dummy credential.');
      const stateFile = resolveProtectedStateFile(mode);
      const trustedPolicy = buildTrustedServicePolicy([liveCommentGateConfig.issueNumber], stateFile);
      const receipt = await postAssignedComment(key, trustedPolicy, liveCommentGateConfig);
      console.log('PASS: Developer App live comment verification; sanitized receipt: ' + JSON.stringify(receipt));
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
