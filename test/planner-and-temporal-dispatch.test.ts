import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BrokerError } from '../scripts/credential-broker.mjs';
import { readProject1ViaPlannerApp, updateProject1FieldsViaPlannerApp } from '../scripts/planner-broker.mjs';
import { loadOrSyncBoardAsync, syncExecutionResultToBoard } from '../scripts/project-board-client.mjs';
import { claimReadyDispatch, listDispatchRecords, pollAndDispatchReadyQueue } from '../scripts/temporal-dispatch.mjs';
import { approveAuthorization, consumeAuthorization, enrollOwnerCredential, proposeAuthorization } from '../scripts/sec002-auth-core.mjs';

test('planner-broker reads/updates Organization Project #1 with exact permissions and mandatory token revocation', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const calls = [];
  let revoked = false;

  const mockReq = async (method, path, cred, body) => {
    calls.push({ method, path, body });
    if (path === '/app') return { id: 9001, slug: 'morville-agent-planner', owner: { login: 'Morville-Studios', type: 'Organization' } };
    if (path === '/orgs/Morville-Studios/installation') return { id: 777, app_id: 9001, suspended_at: null };
    if (path === '/app/installations/777/access_tokens') {
      return { token: 'ghs_plannerTestToken_123456', permissions: body.permissions };
    }
    if (path === '/graphql' && method === 'POST') {
      if (String(body.query).includes('updateProjectV2ItemFieldValue')) {
        return { data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: 'PVTI_1' } } } };
      }
      return {
        data: {
          organization: {
            projectV2: {
              id: 'PVT_1',
              title: 'Morville Project Manager #1',
              fields: { nodes: [{ id: 'F_STATUS', name: 'Status', options: [{ id: 'O_WAIT', name: 'Awaiting Merging' }] }] },
              items: {
                nodes: [{
                  id: 'PVTI_1',
                  fieldValues: { nodes: [{ name: 'Ready', field: { name: 'Status' } }] },
                  content: { number: 75, title: 'Worker task', url: 'https://example.test/75', state: 'OPEN' }
                }]
              }
            }
          }
        }
      };
    }
    if (method === 'DELETE' && path === '/installation/token') {
      revoked = true;
      return null;
    }
    throw new Error('Unexpected planner request: ' + path);
  };

  const readRes = await readProject1ViaPlannerApp(pem, { appId: 9001 }, mockReq);
  assert.equal(readRes.authSource, 'planner_app_broker');
  assert.equal(readRes.tokenRevoked, true);
  assert.equal(readRes.project.id, 'PVT_1');
  assert.equal(revoked, true);

  revoked = false;
  const updRes = await updateProject1FieldsViaPlannerApp(pem, {
    appId: 9001,
    projectId: 'PVT_1',
    itemId: 'PVTI_1',
    updates: [{ fieldId: 'F_STATUS', optionId: 'O_WAIT' }]
  }, mockReq);
  assert.equal(updRes.updatedCount, 1);
  assert.equal(updRes.tokenRevoked, true);
  assert.equal(revoked, true);

  // If revocation fails, fail closed cleanly
  const failRevokeReq = async (method, path, cred, body) => {
    if (method === 'DELETE' && path === '/installation/token') throw new BrokerError('revoke failed');
    return mockReq(method, path, cred, body);
  };
  await assert.rejects(() => readProject1ViaPlannerApp(pem, { appId: 9001 }, failRevokeReq), /revocation failed/);
});

test('syncExecutionResultToBoard pushes status back via Planner App and blocks #54/#56 dispatch', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pma-plan-sync-'));
  chmodSync(dir, 0o700);
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  let postedComment = null;

  const mockReq = async (method, path, _cred, body) => {
    if (path === '/app') return { id: 9001, slug: 'morville-agent-planner', owner: { login: 'Morville-Studios', type: 'Organization' } };
    if (path === '/orgs/Morville-Studios/installation') return { id: 777, app_id: 9001, suspended_at: null };
    if (path === '/app/installations/777/access_tokens') return { token: 'ghs_plannerTestToken_123456', permissions: body.permissions };
    if (path === '/graphql') {
      if (String(body.query).includes('updateProjectV2ItemFieldValue')) {
        return { data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: 'PVTI_75' } } } };
      }
      return {
        data: {
          organization: {
            projectV2: {
              id: 'PVT_1',
              title: 'Morville Project Manager #1',
              fields: { nodes: [{ id: 'F_STATUS', name: 'Status', options: [{ id: 'O_WAIT', name: 'Awaiting Merging' }] }] },
              items: {
                nodes: [
                  { id: 'PVTI_54', fieldValues: { nodes: [{ name: 'Ready', field: { name: 'Status' } }] }, content: { number: 54, title: 'Umbrella', url: 'u', state: 'OPEN' } },
                  { id: 'PVTI_75', fieldValues: { nodes: [{ name: 'Ready', field: { name: 'Status' } }] }, content: { number: 75, title: 'Feature', url: 'u', state: 'OPEN' } }
                ]
              }
            }
          }
        }
      };
    }
    if (method === 'DELETE') return null;
    throw new Error('Unexpected ' + path);
  };

  try {
    const board = await loadOrSyncBoardAsync(dir, {
      plannerApp: { keyPem: pem, appId: 9001, request: mockReq }
    });
    assert.equal(board.mode, 'planner_app_project_v2');
    assert.deepEqual(board.reconciled.excludedUmbrellaIssues, [54]);
    assert.deepEqual(board.reconciled.dispatchableReadyQueue.map(i => i.issueNumber), [75]);

    const synced = await syncExecutionResultToBoard(dir, {
      issueNumber: 75,
      status: 'ready_for_chief_review',
      commitSha: 'deadbeef1234',
      testSummary: '53 passed',
      temporalWorkflow: { workflowId: 'coord-ready-75' },
      sec002Grant: { authId: 'auth-75' }
    }, {
      plannerApp: { keyPem: pem, appId: 9001, request: mockReq },
      commentPoster: async payload => { postedComment = payload; }
    });
    assert.equal(synced.upstreamSynced, true);
    assert.equal(synced.syncAuthSource, 'planner_app_broker');
    assert.equal(synced.commentPosted, true);
    assert.equal(postedComment.issueNumber, 75);
    assert.equal(postedComment.status, 'Awaiting Merging');

    // Durable Ready deduplication & #54/#56 umbrella guards
    const dispatchDb = join(dir, 'temporal-dispatch.sqlite');
    assert.equal(claimReadyDispatch(dispatchDb, { issueNumber: 54 }).claimed, false);
    assert.equal(claimReadyDispatch(dispatchDb, { issueNumber: 56 }).claimed, false);
    const first = claimReadyDispatch(dispatchDb, { issueNumber: 75, revisionKey: 'epoch-1' });
    assert.equal(first.claimed, true);
    const dup = claimReadyDispatch(dispatchDb, { issueNumber: 75, revisionKey: 'epoch-1' });
    assert.equal(dup.claimed, false);
    assert.equal(dup.reason, 'duplicate_dispatch');
    assert.equal(listDispatchRecords(dispatchDb).length, 1);

    // Offline poll with #54 Ready & no Temporal needed when #54/#56 filtered out
    const emptyPoll = await pollAndDispatchReadyQueue({
      stateDir: dir,
      dbPath: dispatchDb,
      skipGitHub: true
    });
    assert.deepEqual(emptyPoll.skippedUmbrella, [54]);

    // Passkey enforcement negative & positive matrix
    const authDb = join(dir, 'auth.sqlite');
    const { privateKey: pPriv, publicKey: pPub } = generateKeyPairSync('ed25519');
    enrollOwnerCredential(authDb, { credentialId: 'enforce-cred', publicKeySpki: pPub.export({ format: 'pem', type: 'spki' }) });
    const action = { operation: 'submit_coordinated_milestone', issueNumber: 75, commitSha: 'deadbeef1234' };
    const proposed = proposeAuthorization(authDb, { authId: 'enforce-1', action });
    // 1) Unapproved fails
    assert.throws(() => consumeAuthorization(authDb, { authId: 'enforce-1', action, callerId: 'integrator' }), /could not be consumed/);
    // 2) UV=false fails
    const signedData = Buffer.from(createHash('sha256').update(proposed.challenge).digest());
    assert.throws(() => approveAuthorization(authDb, {
      authId: 'enforce-1',
      credentialId: 'enforce-cred',
      clientDataChallenge: proposed.challenge,
      userVerified: false,
      signCount: 1,
      signedData,
      signatureBase64Url: sign(null, signedData, pPriv).toString('base64url'),
      expectedRpId: 'localhost',
      actualRpId: 'localhost',
      expectedOrigin: 'http://localhost:8787',
      actualOrigin: 'http://localhost:8787'
    }), /UV=1/);
    // 3) Valid approval succeeds, tampered action rejected, valid consume works once, replay rejected
    approveAuthorization(authDb, {
      authId: 'enforce-1',
      credentialId: 'enforce-cred',
      clientDataChallenge: proposed.challenge,
      userVerified: true,
      signCount: 1,
      signedData,
      signatureBase64Url: sign(null, signedData, pPriv).toString('base64url'),
      expectedRpId: 'localhost',
      actualRpId: 'localhost',
      expectedOrigin: 'http://localhost:8787',
      actualOrigin: 'http://localhost:8787'
    });
    assert.throws(() => consumeAuthorization(authDb, { authId: 'enforce-1', action: { ...action, commitSha: 'tamper' }, callerId: 'integrator' }), /could not be consumed/);
    assert.equal(consumeAuthorization(authDb, { authId: 'enforce-1', action, callerId: 'integrator' }).consumed, true);
    assert.throws(() => consumeAuthorization(authDb, { authId: 'enforce-1', action, callerId: 'integrator' }), /could not be consumed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
