import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readDeveloperTicket, reportDeveloperInstruction } from '../scripts/developer-comm.mjs';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const key = privateKey.export({ type: 'pkcs8', format: 'pem' });
const now = Date.parse('2026-12-20T10:00:00Z');
const dummyToken = 'ghs_DUMMY_DEV_COMM_TOKEN_NOT_REAL';
const repo = 'Morville-Studios/project-manager-agent';

function createMockGitHub() {
  const calls: { method: string; path: string; body?: any }[] = [];
  const request = async (method: 'GET' | 'POST' | 'DELETE', path: string, _cred: string, body?: unknown) => {
    calls.push({ method, path, body });
    if (method === 'GET' && path === '/app')
      return { id: 6264319, slug: 'morville-agent-developer', owner: { login: 'Morville-Studios', type: 'Organization' } };
    if (method === 'GET' && path === `/repos/${repo}/installation`)
      return {
        id: 194305360, app_id: 6264319, account: { login: 'Morville-Studios', type: 'Organization' },
        repository_selection: 'selected', suspended_at: null
      };
    if (method === 'POST' && path === '/app/installations/194305360/access_tokens')
      return {
        token: dummyToken,
        expires_at: new Date(now + 3600_000).toISOString(),
        permissions: (body as any)?.permissions?.issues === 'write'
          ? { issues: 'write', metadata: 'read' }
          : { issues: 'read', metadata: 'read' }
      };
    if (method === 'GET' && path === '/installation/repositories?per_page=2')
      return { total_count: 1, repositories: [{ id: 1499961954, full_name: repo }] };
    if (method === 'GET' && path === `/repos/${repo}/issues/51`)
      return { number: 51, state: 'open', title: 'Assigned ticket', body: 'See ARCH-51-01', user: { login: 'adonisv79' } };
    if (method === 'GET' && path === `/repos/${repo}/issues/51/comments?per_page=50&page=1`)
      return [{ id: 201, user: { login: 'adonisv79' }, created_at: '2026-12-20T02:29:42Z', body: 'INSTRUCTION | ARCH-51-01 | ARCH-51-00' }];
    if (method === 'POST' && path === `/repos/${repo}/issues/51/comments`)
      return { id: 951, user: { id: 370236166, login: 'morville-agent-developer[bot]', type: 'Bot' } };
    if (method === 'DELETE' && path === '/installation/token') return null;
    throw new Error(`Unexpected request: ${method} ${path}`);
  };
  return { request, calls };
}

function withTempState(fn: (stateFile: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'pma-devcomm-test-'));
  chmodSync(dir, 0o700);
  const stateFile = join(dir, 'comm-state.json');
  return fn(stateFile).finally(() => rmSync(dir, { recursive: true, force: true }));
}

function policy(stateFile: string, offsetMs = 0) {
  return {
    callerRole: 'developer',
    expectedAssignedAgent: 'developer',
    pinnedIssues: [51],
    stateFile,
    cooldownMs: 30_000,
    now: now + offsetMs
  };
}

test('readDeveloperTicket reads pinned ticket as untrusted data and extracts instruction IDs', async () => {
  await withTempState(async stateFile => {
    const { request, calls } = createMockGitHub();
    const res = await readDeveloperTicket(key, policy(stateFile), { issueNumber: 51 }, request);
    assert.equal(res.untrustedData, true);
    assert.deepEqual(res.instructionsFound, ['ARCH-51-01', 'ARCH-51-00']);
    assert.equal(res.tokenRevoked, true);
    assert.equal(calls.at(-1)?.method, 'DELETE');
  });
});

test('reportDeveloperInstruction deduplicates ack/completed, blocks post-completion edits, and supports blocked', async () => {
  await withTempState(async stateFile => {
    const { request, calls } = createMockGitHub();

    const ack = await reportDeveloperInstruction(key, policy(stateFile), {
      issueNumber: 51, instructionId: 'ARCH-51-01', kind: 'ack', summary: 'Starting work.'
    }, request);
    assert.equal(ack.commentId, 951);
    assert.equal(ack.replayed, false);
    assert.equal(ack.tokenRevoked, true);

    const ackReplay = await reportDeveloperInstruction(key, policy(stateFile, 1000), {
      issueNumber: 51, instructionId: 'ARCH-51-01', kind: 'ack', summary: 'Starting work.'
    }, request);
    assert.equal(ackReplay.replayed, true);

    const completed = await reportDeveloperInstruction(key, policy(stateFile, 40_000), {
      issueNumber: 51,
      instructionId: 'ARCH-51-01',
      kind: 'completed',
      commit: '1234567',
      pr: '#52',
      tests: '31 passed'
    }, request);
    assert.equal(completed.replayed, false);
    assert.equal(completed.tokenRevoked, true);

    // Post-completion ack or blocked must be rejected
    await assert.rejects(() => reportDeveloperInstruction(key, policy(stateFile, 80_000), {
      issueNumber: 51, instructionId: 'ARCH-51-01', kind: 'ack'
    }, request), /already COMPLETED/);

    await assert.rejects(() => reportDeveloperInstruction(key, policy(stateFile, 80_000), {
      issueNumber: 51, instructionId: 'ARCH-51-01', kind: 'blocked', reason: 'Late'
    }, request), /already COMPLETED/);

    // Different instruction can report blocked
    const blocked = await reportDeveloperInstruction(key, policy(stateFile, 80_000), {
      issueNumber: 51, instructionId: 'ARCH-51-99', kind: 'blocked', reason: 'Awaiting owner approval.'
    }, request);
    assert.equal(blocked.kind, 'blocked');
    assert.equal(calls.at(-1)?.method, 'DELETE');
    assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).activeTokenLease, null);
  });
});

test('reportDeveloperInstruction rejects invalid schemas, secret leaks, forged caller, and unpinned issues', async () => {
  await withTempState(async stateFile => {
    const { request, calls } = createMockGitHub();

    await assert.rejects(() => reportDeveloperInstruction(key, policy(stateFile), {
      issueNumber: 51, instructionId: 'BAD-ID', kind: 'ack'
    }, request), /instructionId/);

    await assert.rejects(() => reportDeveloperInstruction(key, policy(stateFile), {
      issueNumber: 51, instructionId: 'ARCH-51-01', kind: 'completed', commit: 'bad', pr: '#52', tests: 'ok'
    }, request), /commit SHA/);

    await assert.rejects(() => reportDeveloperInstruction(key, policy(stateFile), {
      issueNumber: 51, instructionId: 'ARCH-51-01', kind: 'blocked', reason: 'Token ghs_SECRET_12345678'
    }, request), /secret or credential/);

    await assert.rejects(() => reportDeveloperInstruction(key, policy(stateFile), {
      issueNumber: 51, instructionId: 'ARCH-51-01', kind: 'ack', callerRole: 'planner'
    }, request), /contradicts trusted policy/);

    await assert.rejects(() => reportDeveloperInstruction(key, policy(stateFile), {
      issueNumber: 99, instructionId: 'ARCH-51-01', kind: 'ack'
    }, request), /pinned allowlist/);

    assert.equal(calls.length, 0);
  });
});
