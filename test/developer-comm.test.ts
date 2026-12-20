import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { instructionIdempotencyKey, readDeveloperTicket, reportDeveloperInstruction, trustedArchitectIdentity } from '../scripts/developer-comm.mjs';
import { runDeveloperCommCli } from '../scripts/developer-comm-cli.mjs';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const key = privateKey.export({ type: 'pkcs8', format: 'pem' });
const now = Date.parse('2026-12-20T10:00:00Z');
const dummyToken = 'ghs_DUMMY_DEV_COMM_TOKEN_NOT_REAL';
const repo = 'Morville-Studios/project-manager-agent';

function createMockGitHub(overrides: Record<string, unknown> = {}) {
  const calls: { method: string; path: string; body?: any }[] = [];
  const request = async (method: 'GET' | 'POST' | 'DELETE', path: string, _cred: string, body?: unknown) => {
    calls.push({ method, path, body });
    const k = `${method} ${path}`;
    if (k in overrides) return overrides[k];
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
      return [{ id: 201, user: { id: trustedArchitectIdentity.authorId, login: trustedArchitectIdentity.authorLogin }, created_at: '2026-12-20T02:29:42Z', body: 'INSTRUCTION | ARCH-51-01 | ARCH-51-00' }];
    if (method === 'POST' && path === `/repos/${repo}/issues/51/comments`)
      return { id: 951, user: { id: 370236166, login: 'morville-agent-developer[bot]', type: 'Bot' } };
    if (method === 'DELETE' && path === '/installation/token') return null;
    throw new Error(`Unexpected request: ${method} ${path}`);
  };
  return { request, calls };
}

function withTempState(fn: (stateFile: string, dir: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'pma-devcomm-test-'));
  chmodSync(dir, 0o700);
  const stateFile = join(dir, 'comm-state.json');
  return fn(stateFile, dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

function policy(stateFile: string, offsetMs = 0, overrides: Record<string, unknown> = {}) {
  return {
    callerRole: 'developer',
    expectedAssignedAgent: 'developer',
    pinnedIssues: [51],
    pinnedInstruction: {
      instructionId: 'ARCH-51-01',
      commentId: 201,
      expectedAuthorId: trustedArchitectIdentity.authorId,
      expectedAuthorLogin: trustedArchitectIdentity.authorLogin,
      revision: 1,
      superseded: false,
      ...overrides
    },
    stateFile,
    cooldownMs: 30_000,
    now: now + offsetMs
  };
}

test('readDeveloperTicket verifies authenticated architect comment and frames arbitrary mentions as untrusted', async () => {
  await withTempState(async stateFile => {
    const { request } = createMockGitHub();
    const res = await readDeveloperTicket(key, policy(stateFile), { issueNumber: 51 }, request);
    assert.equal(res.untrustedData, true);
    assert.deepEqual(res.untrustedMentions, ['ARCH-51-01', 'ARCH-51-00']);
    assert.equal(res.trustedInstructionMatch.verified, true);
    assert.equal(res.trustedInstructionMatch.authorId, trustedArchitectIdentity.authorId);

    // Spoofed author ID on comment 201 must fail trustedInstructionMatch
    const spoofed = createMockGitHub({
      [`GET /repos/${repo}/issues/51/comments?per_page=50&page=1`]: [
        { id: 201, user: { id: 999999, login: 'attacker' }, created_at: '2026-12-20T02:29:42Z', body: 'ARCH-51-01' }
      ]
    });
    const unverified = await readDeveloperTicket(key, policy(stateFile, 1000), { issueNumber: 51 }, spoofed.request);
    assert.equal(unverified.trustedInstructionMatch.verified, false);
  });
});

test('reportDeveloperInstruction enforces namespaced keys, locked lifecycle transitions, blocked->completed, and stale/superseded rejection', async () => {
  assert.equal(instructionIdempotencyKey(51, 'ARCH-51-01', 1, 'ack'), 'r1499961954-i51-arch-51-01-v1-ack');

  await withTempState(async stateFile => {
    const { request, calls } = createMockGitHub();

    // Explicit blocked -> completed transition allowed; blocked -> ack rejected
    const blocked = await reportDeveloperInstruction(key, policy(stateFile), {
      issueNumber: 51, instructionId: 'ARCH-51-01', revision: 1, kind: 'blocked', reason: 'Awaiting review.'
    }, request);
    assert.equal(blocked.kind, 'blocked');

    await assert.rejects(() => reportDeveloperInstruction(key, policy(stateFile, 40_000), {
      issueNumber: 51, instructionId: 'ARCH-51-01', revision: 1, kind: 'ack'
    }, request), /BLOCKED/);

    const completed = await reportDeveloperInstruction(key, policy(stateFile, 40_000), {
      issueNumber: 51, instructionId: 'ARCH-51-01', revision: 1, kind: 'completed',
      commit: '1234567', pr: '#52', tests: '34 passed'
    }, request);
    assert.equal(completed.kind, 'completed');
    assert.equal(completed.transitionFromBlocked, true);

    // Post-completion ack or blocked rejected inside locked transaction
    await assert.rejects(() => reportDeveloperInstruction(key, policy(stateFile, 80_000), {
      issueNumber: 51, instructionId: 'ARCH-51-01', revision: 1, kind: 'ack'
    }, request), /already COMPLETED/);

    // Restart/replay from persisted state returns replayed=true without extra POST
    const callsBefore = calls.length;
    const replay = await reportDeveloperInstruction(key, policy(stateFile, 80_000), {
      issueNumber: 51, instructionId: 'ARCH-51-01', revision: 1, kind: 'completed',
      commit: '1234567', pr: '#52', tests: '34 passed'
    }, request);
    assert.equal(replay.replayed, true);
    assert.equal(calls.length, callsBefore);

    // Superseded & stale revision rejected
    await assert.rejects(() => reportDeveloperInstruction(key, policy(stateFile, 120_000, { superseded: true }), {
      issueNumber: 51, instructionId: 'ARCH-51-01', revision: 1, kind: 'ack'
    }, request), /superseded/);

    // Seed v2 claim and verify v1 is rejected as stale
    await reportDeveloperInstruction(key, policy(stateFile, 120_000, { revision: 2 }), {
      issueNumber: 51, instructionId: 'ARCH-51-01', revision: 2, kind: 'ack'
    }, request);
    await assert.rejects(() => reportDeveloperInstruction(key, policy(stateFile, 160_000, { revision: 1 }), {
      issueNumber: 51, instructionId: 'ARCH-51-01', revision: 1, kind: 'completed',
      commit: '1234567', pr: '#52', tests: '34 passed'
    }, request), /stale/);
  });
});

test('locked lifecycle fails closed on malformed state and serializes concurrent attempts', async () => {
  await withTempState(async stateFile => {
    writeFileSync(stateFile, '{corrupt json', { mode: 0o600 });
    await assert.rejects(() => reportDeveloperInstruction(key, policy(stateFile), {
      issueNumber: 51, instructionId: 'ARCH-51-01', revision: 1, kind: 'ack'
    }, createMockGitHub().request), /could not be read/);
  });

  await withTempState(async stateFile => {
    const { request } = createMockGitHub();
    const results = await Promise.allSettled([
      reportDeveloperInstruction(key, policy(stateFile), {
        issueNumber: 51, instructionId: 'ARCH-51-01', revision: 1, kind: 'ack', summary: 'Concurrent 1'
      }, request),
      reportDeveloperInstruction(key, policy(stateFile), {
        issueNumber: 51, instructionId: 'ARCH-51-01', revision: 1, kind: 'ack', summary: 'Concurrent 2'
      }, request)
    ]);
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
    assert.equal(results.filter(r => r.status === 'rejected').length, 1);
  });
});

test('developer-comm-cli provides authenticated dummy interface, rejects non-dummy mode and unsafe state-dir', async () => {
  await assert.rejects(() => runDeveloperCommCli(['--action', 'read']), /Only --dummy mode/);
  await assert.rejects(() => runDeveloperCommCli(['--dummy', '--action', 'read', '--state-dir', '/etc/unsafe']), /under tmpdir/);

  await withTempState(async (_stateFile, dir) => {
    const readRes = await runDeveloperCommCli(['--dummy', '--action', 'read', '--state-dir', dir]);
    assert.equal(readRes.trustedInstructionMatch.verified, true);
    assert.ok(!JSON.stringify(readRes).includes('ghs_'));

    const ackRes = await runDeveloperCommCli(['--dummy', '--action', 'report', '--kind', 'ack', '--state-dir', dir]);
    assert.equal(ackRes.kind, 'ack');
    assert.equal(ackRes.tokenRevoked, true);
    assert.ok(!JSON.stringify(ackRes).includes('ghs_'));
  });
});

test('reportDeveloperInstruction sets transitionFromBlocked=false on direct completion and enforces verifyBeforeReport', async () => {
  await withTempState(async stateFile => {
    const { request } = createMockGitHub();
    const direct = await reportDeveloperInstruction(key, policy(stateFile), {
      issueNumber: 51, instructionId: 'ARCH-51-01', revision: 1, kind: 'completed',
      verifyBeforeReport: true, commit: '1234567', pr: '#52', tests: '35 passed'
    }, request);
    assert.equal(direct.transitionFromBlocked, false);
  });

  await withTempState(async stateFile => {
    const unverified = createMockGitHub({
      [`GET /repos/${repo}/issues/51/comments?per_page=50&page=1`]: []
    });
    await assert.rejects(() => reportDeveloperInstruction(key, policy(stateFile), {
      issueNumber: 51, instructionId: 'ARCH-51-01', revision: 1, kind: 'ack', verifyBeforeReport: true
    }, unverified.request), /could not be verified/);
  });
});
