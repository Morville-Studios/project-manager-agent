import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import { githubRequest, verifyDeveloperInstallation, type BrokerRequest } from '../scripts/credential-broker.mjs';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const key = privateKey.export({ type: 'pkcs8', format: 'pem' });
const now = Date.parse('2026-12-18T00:00:00Z');
const token = 'ghs_DUMMY_TEST_TOKEN_NOT_REAL';
const repo = 'Morville-Studios/project-manager-agent';
function fixture(overrides: Record<string, unknown> = {}) {
  const calls: { method: string; path: string; credential: string; body?: unknown }[] = [];
  const responses: Record<string, any> = {
    '/app': { id: 6264319, slug: 'morville-agent-developer', owner: { login: 'Morville-Studios', type: 'Organization' } },
    ['/repos/' + repo + '/installation']: { id: 1234, app_id: 6264319, account: { login: 'Morville-Studios', type: 'Organization' }, repository_selection: 'selected', suspended_at: null },
    '/app/installations/1234/access_tokens': { token, expires_at: new Date(now + 3600000).toISOString(), permissions: { issues: 'read', metadata: 'read' } },
    '/installation/repositories?per_page=2': { total_count: 1, repositories: [{ id: 1499961954, full_name: repo }] },
    ['/repos/' + repo + '/issues/24']: { id: 7081846613, number: 24 },
    '/installation/token': null,
    ...overrides
  };
  const request: BrokerRequest = async (method, path, credential, body) => {
    calls.push({ method, path, credential, body });
    if (!(path in responses)) throw new Error('unexpected request');
    if (responses[path] instanceof Error) throw responses[path];
    return responses[path];
  };
  return { request, calls };
}
test('broker signs JWT, mints exact read-only token, verifies scope, revokes, returns no credentials', async () => {
  const { request, calls } = fixture();
  const result = await verifyDeveloperInstallation(key, request, now);
  assert.deepEqual(result, { appId: 6264319, installationId: 1234, repoId: 1499961954, issue: 24, tokenRevoked: true });
  assert.deepEqual(calls.map(c => [c.method, c.path]), [
    ['GET', '/app'], ['GET', '/repos/' + repo + '/installation'], ['POST', '/app/installations/1234/access_tokens'],
    ['GET', '/installation/repositories?per_page=2'], ['GET', '/repos/' + repo + '/issues/24'], ['DELETE', '/installation/token']
  ]);
  assert.deepEqual(calls[2].body, { repository_ids: [1499961954], permissions: { issues: 'read' } });
  const [header, payload, signature] = calls[0].credential.split('.');
  assert.equal(JSON.parse(Buffer.from(header, 'base64url').toString()).alg, 'RS256');
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
  assert.equal(claims.iss, '6264319');
  assert.equal(claims.exp - claims.iat, 600);
  assert.ok(verify('RSA-SHA256', Buffer.from(header + '.' + payload), publicKey, Buffer.from(signature, 'base64url')));
  assert.ok(calls.slice(3).every(c => c.credential === token));
  assert.ok(!JSON.stringify(result).includes(token));
});
test('wrong App or unrestricted installation cannot mint', async () => {
  for (const [path, data] of [
    ['/app', { id: 999 }],
    ['/repos/' + repo + '/installation', { id: 1234, app_id: 6264319, repository_selection: 'all' }]
  ] as const) {
    const { request, calls } = fixture({ [path]: data });
    await assert.rejects(() => verifyDeveloperInstallation(key, request, now), /Unexpected/);
    assert.ok(calls.every(c => c.method === 'GET'));
  }
});
test('wrong permissions, expiry or repository scope revoke minted token and reject', async () => {
  for (const overrides of [
    { '/app/installations/1234/access_tokens': { token, expires_at: new Date(now + 3600000).toISOString(), permissions: { issues: 'write', metadata: 'read' } } },
    { '/app/installations/1234/access_tokens': { token, expires_at: new Date(now - 1).toISOString(), permissions: { issues: 'read', metadata: 'read' } } },
    { '/installation/repositories?per_page=2': { total_count: 2, repositories: [] } }
  ]) {
    const { request, calls } = fixture(overrides);
    await assert.rejects(() => verifyDeveloperInstallation(key, request, now), /scope|expiry/);
    assert.equal(calls.at(-1)?.path, '/installation/token');
    assert.equal(calls.at(-1)?.method, 'DELETE');
  }
});
test('request failure redacts error and still revokes; revocation failure cannot report success', async () => {
  const read = fixture({ ['/repos/' + repo + '/issues/24']: new Error(token) });
  await assert.rejects(() => verifyDeveloperInstallation(key, read.request, now), error => error instanceof Error && !error.message.includes(token));
  assert.equal(read.calls.at(-1)?.method, 'DELETE');
  const revoke = fixture({ '/installation/token': new Error(token) });
  await assert.rejects(() => verifyDeveloperInstallation(key, revoke.request, now), /revocation failed/);
});
test('mintVerifiedToken escalates revocation failure even when token scope validation also failed', async () => {
  const { request } = fixture({
    '/app/installations/1234/access_tokens': { token, expires_at: new Date(now + 3600000).toISOString(), permissions: { issues: 'write', metadata: 'read' } },
    '/installation/token': new Error(token)
  });
  await assert.rejects(() => verifyDeveloperInstallation(key, request, now), /revocation failed/);
});
test('githubRequest uses fixed endpoint templates, allowlisted error categories, and drops reflected secrets/Unicode controls', async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () => new Response(JSON.stringify({
      message: 'Resource not accessible by integration',
      documentation_url: 'https://docs.github.com/rest/issues/comments'
    }), { status: 403, headers: { 'Content-Type': 'application/json' } })) as typeof fetch;
    await assert.rejects(
      () => githubRequest('POST', '/repos/Morville-Studios/project-manager-agent/issues/43/comments', 'ghs_SECRET_TOKEN_VALUE', { body: 'hi' }),
      (err: Error) => {
        assert.equal(err.message, 'GitHub broker request failed with HTTP 403 on POST /repos/.../issues/{issueNumber}/comments: permission_denied (Resource not accessible by integration).');
        assert.ok(!err.message.includes('ghs_SECRET_TOKEN_VALUE'));
        assert.ok(!err.message.includes('documentation_url'));
        return true;
      }
    );

    globalThis.fetch = (async () => new Response(JSON.stringify({
      message: 'The permissions requested are not granted to this installation.'
    }), { status: 422, headers: { 'Content-Type': 'application/json' } })) as typeof fetch;
    await assert.rejects(
      () => githubRequest('POST', '/app/installations/194305360/access_tokens', 'eyJ_JWT_SECRET_HEADER.payload.sig'),
      (err: Error) => {
        assert.equal(err.message, 'GitHub broker request failed with HTTP 422 on POST /app/installations/{installationId}/access_tokens: installation_permissions_not_granted (The permissions requested are not granted to this installation.).');
        assert.ok(!err.message.includes('eyJ_JWT_SECRET_HEADER'));
        return true;
      }
    );

    globalThis.fetch = (async () => new Response(JSON.stringify({
      message: 'Reflected \u001b[31m\u202e arbitrary_secret_body_999 ghs_LEAKED_12345678 Bearer supersecret999'
    }), { status: 422 })) as typeof fetch;
    await assert.rejects(
      () => githubRequest('GET', '/installation/repositories?per_page=2', 'ghs_SECRET'),
      (err: Error) => {
        assert.equal(err.message, 'GitHub broker request failed with HTTP 422 on GET /installation/repositories: unrecognized_remote_error.');
        assert.ok(!err.message.includes('arbitrary_secret_body_999'));
        assert.ok(!err.message.includes('ghs_LEAKED_12345678'));
        assert.ok(!err.message.includes('\u001b'));
        return true;
      }
    );

    globalThis.fetch = (async () => { throw new Error('connect ECONNREFUSED Bearer ghs_SHOULD_NOT_LEAK'); }) as typeof fetch;
    await assert.rejects(
      () => githubRequest('GET', '/app', 'jwt_secret'),
      (err: Error) => {
        assert.equal(err.message, 'GitHub broker request failed (network_error) on GET /app.');
        assert.ok(!err.message.includes('ghs_SHOULD_NOT_LEAK'));
        return true;
      }
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});
