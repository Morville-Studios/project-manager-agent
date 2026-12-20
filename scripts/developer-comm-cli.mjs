// Local authenticated developer communication interface CLI (dummy-only, issue #51).
// Never accesses real private keys, never invokes sudo, and never bypasses the credential broker.
// Live mode remains disabled until separately approved by the owner.
import { generateKeyPairSync } from 'node:crypto';
import { lstatSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { BrokerError } from './credential-broker.mjs';
import { readDeveloperTicket, reportDeveloperInstruction, trustedArchitectIdentity } from './developer-comm.mjs';

async function readBoundedStdin(maxBytes = 16384) {
  let total = 0;
  const chunks = [];
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) throw new BrokerError('Input payload too large.');
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function resolveSafeDummyStateDir(rawDir) {
  const base = resolve(tmpdir());
  const resolved = resolve(rawDir);
  if (!resolved.startsWith(base + '/') || resolved === base)
    throw new BrokerError('Dummy state-dir must be a subdirectory under tmpdir.');
  mkdirSync(resolved, { recursive: true, mode: 0o700 });
  const info = lstatSync(resolved);
  if (!info.isDirectory() || (info.mode & 0o022) !== 0)
    throw new BrokerError('Dummy state-dir is not a protected directory.');
  return resolved;
}

function parseArgs(argv) {
  const opts = { dummy: false, action: '', stateDir: join(tmpdir(), 'pma-devcomm-cli-dummy'), issueNumber: 51, instructionId: 'ARCH-51-01', revision: 1, kind: 'ack', summary: 'Dummy CLI ack.' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dummy') opts.dummy = true;
    else if (arg === '--action') opts.action = argv[++i] ?? '';
    else if (arg === '--state-dir') opts.stateDir = argv[++i] ?? '';
    else if (arg === '--kind') opts.kind = argv[++i] ?? '';
    else if (arg === '--summary') opts.summary = argv[++i] ?? '';
    else if (arg === '--commit') opts.commit = argv[++i] ?? '';
    else if (arg === '--pr') opts.pr = argv[++i] ?? '';
    else if (arg === '--tests') opts.tests = argv[++i] ?? '';
    else if (arg === '--reason') opts.reason = argv[++i] ?? '';
    else if (arg === '--stdin') opts.stdin = true;
    else throw new BrokerError('Unsupported CLI argument.');
  }
  return opts;
}

export async function runDeveloperCommCli(argv, requestOverride) {
  const opts = parseArgs(argv);
  if (!opts.dummy) throw new BrokerError('Only --dummy mode is authorized; live communication requires separate owner approval.');
  if (opts.action !== 'read' && opts.action !== 'report') throw new BrokerError('Expected --action read or --action report.');

  let workerInput = {
    issueNumber: opts.issueNumber,
    instructionId: opts.instructionId,
    revision: opts.revision,
    kind: opts.kind,
    summary: opts.summary,
    commit: opts.commit,
    pr: opts.pr,
    tests: opts.tests,
    reason: opts.reason
  };
  if (opts.stdin) {
    const raw = await readBoundedStdin(16384);
    workerInput = JSON.parse(raw);
  }

  const safeDir = resolveSafeDummyStateDir(opts.stateDir);
  const stateFile = join(safeDir, 'dummy-comm-state.json');

  // Trusted service policy is constructed outside workerInput; worker cannot override role/pinnedInstruction/stateFile.
  const trustedPolicy = Object.freeze({
    callerRole: 'developer',
    expectedAssignedAgent: 'developer',
    pinnedIssues: [51],
    pinnedInstruction: Object.freeze({
      instructionId: 'ARCH-51-01',
      commentId: 201,
      expectedAuthorId: trustedArchitectIdentity.authorId,
      expectedAuthorLogin: trustedArchitectIdentity.authorLogin,
      revision: 1,
      superseded: false
    }),
    stateFile,
    cooldownMs: 0,
    now: Date.now()
  });

  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const dummyToken = 'ghs_DUMMY_CLI_TOKEN_NOT_REAL';
  const mockReq = requestOverride ?? (async (method, path, _cred, body) => {
    if (path === '/app') return { id: 6264319, slug: 'morville-agent-developer', owner: { login: 'Morville-Studios', type: 'Organization' } };
    if (path === '/repos/Morville-Studios/project-manager-agent/installation')
      return { id: 194305360, app_id: 6264319, account: { login: 'Morville-Studios', type: 'Organization' }, repository_selection: 'selected', suspended_at: null };
    if (path === '/app/installations/194305360/access_tokens')
      return { token: dummyToken, expires_at: new Date(trustedPolicy.now + 3600_000).toISOString(), permissions: body?.permissions?.issues === 'write' ? { issues: 'write', metadata: 'read' } : { issues: 'read', metadata: 'read' } };
    if (path === '/installation/repositories?per_page=2')
      return { total_count: 1, repositories: [{ id: 1499961954, full_name: 'Morville-Studios/project-manager-agent' }] };
    if (method === 'GET' && path === '/repos/Morville-Studios/project-manager-agent/issues/51')
      return { number: 51, state: 'open', title: 'Assigned ticket', body: 'Dummy issue body', user: { login: 'adonisv79' } };
    if (method === 'GET' && path === '/repos/Morville-Studios/project-manager-agent/issues/51/comments?per_page=50&page=1')
      return [{ id: 201, user: { id: trustedArchitectIdentity.authorId, login: trustedArchitectIdentity.authorLogin }, created_at: '2026-12-20T02:29:42Z', body: 'INSTRUCTION | ARCH-51-01' }];
    if (method === 'POST' && path === '/repos/Morville-Studios/project-manager-agent/issues/51/comments')
      return { id: 951, user: { id: 370236166, login: 'morville-agent-developer[bot]', type: 'Bot' } };
    if (method === 'DELETE' && path === '/installation/token') return null;
    throw new BrokerError('Unexpected mock request.');
  });

  if (opts.action === 'read') return readDeveloperTicket(pem, trustedPolicy, workerInput, mockReq);
  return reportDeveloperInstruction(pem, trustedPolicy, workerInput, mockReq);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runDeveloperCommCli(process.argv.slice(2))
    .then(res => console.log(JSON.stringify(res)))
    .catch(err => {
      console.error('Developer comm CLI stopped: ' + (err instanceof BrokerError ? err.message : 'Validation failed.'));
      process.exitCode = 1;
    });
}
