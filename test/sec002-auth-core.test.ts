import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  approveAuthorization,
  consumeAuthorization,
  enrollOwnerCredential,
  proposeAuthorization,
  revokeOwnerCredential
} from '../scripts/sec002-auth-core.mjs';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const spki = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const now = Date.parse('2026-12-20T18:00:00Z');

function withTempDb(fn: (dbPath: string, dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'pma-sec002-test-'));
  chmodSync(dir, 0o700);
  const dbPath = join(dir, 'auth.db');
  try { fn(dbPath, dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

const sampleAction = {
  version: 1,
  project: 'Morville-Studios/project-manager-agent',
  repoId: 1499961954,
  milestone: 'milestone-54',
  prNumber: 55,
  headSha: '2c691b4ee1ff2f34b45d0f6f3401a0aff6355af8',
  operation: 'merge_clean_pr'
};

test('SEC-002 enforces enrollment, action-bound challenge, UV=1, atomic single-use consumption, and blocks replay/mutation', () => {
  withTempDb((dbPath, dir) => {
    enrollOwnerCredential(dbPath, { credentialId: 'cred-1', publicKeySpki: spki, backupEligible: false, signCount: 1, now });
    const prop = proposeAuthorization(dbPath, { authId: 'auth-1', action: sampleAction, ttlMs: 600_000, now });

    const signedData = Buffer.from('authData:' + prop.challenge, 'utf8');
    const sig = sign(null, signedData, privateKey).toString('base64url');

    // UV=0 rejected
    assert.throws(() => approveAuthorization(dbPath, {
      authId: 'auth-1', credentialId: 'cred-1', clientDataChallenge: prop.challenge,
      userVerified: false, signCount: 2, signedData, signatureBase64Url: sig,
      expectedRpId: 'auth.local', actualRpId: 'auth.local', expectedOrigin: 'https://auth.local', actualOrigin: 'https://auth.local', now
    }), /UV=1/);

    // Wrong rpID rejected
    assert.throws(() => approveAuthorization(dbPath, {
      authId: 'auth-1', credentialId: 'cred-1', clientDataChallenge: prop.challenge,
      userVerified: true, signCount: 2, signedData, signatureBase64Url: sig,
      expectedRpId: 'auth.local', actualRpId: 'evil.example', expectedOrigin: 'https://auth.local', actualOrigin: 'https://auth.local', now
    }), /rpID mismatch/);

    // Valid approval
    const approved = approveAuthorization(dbPath, {
      authId: 'auth-1', credentialId: 'cred-1', clientDataChallenge: prop.challenge,
      userVerified: true, signCount: 2, signedData, signatureBase64Url: sig,
      expectedRpId: 'auth.local', actualRpId: 'auth.local', expectedOrigin: 'https://auth.local', actualOrigin: 'https://auth.local', now
    });
    assert.equal(approved.status, 'approved');

    // Scope mutation (changed headSha) fails closed
    assert.throws(() => consumeAuthorization(dbPath, {
      authId: 'auth-1', action: { ...sampleAction, headSha: 'deadbeef' }, callerId: 'integrator-1', now: now + 1000
    }), /could not be consumed/);

    // Exact canonical action consumes once
    const consumed = consumeAuthorization(dbPath, {
      authId: 'auth-1', action: sampleAction, callerId: 'integrator-1', now: now + 2000
    });
    assert.equal(consumed.consumed, true);

    // Replay fails closed
    assert.throws(() => consumeAuthorization(dbPath, {
      authId: 'auth-1', action: sampleAction, callerId: 'integrator-1', now: now + 3000
    }), /could not be consumed/);

    // Unprotected dir rejected
    chmodSync(dir, 0o777);
    assert.throws(() => proposeAuthorization(dbPath, { authId: 'auth-2', action: sampleAction, now }), /not group\/world-writable/);
    chmodSync(dir, 0o700);
  });
});

test('SEC-002 rejects expiry, signCount rollback, and revoked device grants', () => {
  withTempDb(dbPath => {
    enrollOwnerCredential(dbPath, { credentialId: 'cred-2', publicKeySpki: spki, backupEligible: true, signCount: 10, now });
    const p1 = proposeAuthorization(dbPath, { authId: 'auth-exp', action: sampleAction, ttlMs: 5000, now });
    const signedData = Buffer.from('authData:' + p1.challenge, 'utf8');
    const sig = sign(null, signedData, privateKey).toString('base64url');

    // signCount rollback (5 <= 10) rejected
    assert.throws(() => approveAuthorization(dbPath, {
      authId: 'auth-exp', credentialId: 'cred-2', clientDataChallenge: p1.challenge,
      userVerified: true, signCount: 5, signedData, signatureBase64Url: sig, now
    }), /rollback/);

    approveAuthorization(dbPath, {
      authId: 'auth-exp', credentialId: 'cred-2', clientDataChallenge: p1.challenge,
      userVerified: true, signCount: 11, signedData, signatureBase64Url: sig, now
    });

    // Expired grant fails closed
    assert.throws(() => consumeAuthorization(dbPath, {
      authId: 'auth-exp', action: sampleAction, callerId: 'integrator-1', now: now + 10_000
    }), /could not be consumed/);

    // Revocation invalidates unconsumed approved grants
    const p2 = proposeAuthorization(dbPath, { authId: 'auth-rev', action: sampleAction, ttlMs: 600_000, now });
    const sd2 = Buffer.from('authData:' + p2.challenge, 'utf8');
    approveAuthorization(dbPath, {
      authId: 'auth-rev', credentialId: 'cred-2', clientDataChallenge: p2.challenge,
      userVerified: true, signCount: 12, signedData: sd2, signatureBase64Url: sign(null, sd2, privateKey).toString('base64url'), now
    });
    revokeOwnerCredential(dbPath, { credentialId: 'cred-2', now: now + 100 });
    assert.throws(() => consumeAuthorization(dbPath, {
      authId: 'auth-rev', action: sampleAction, callerId: 'integrator-1', now: now + 200
    }), /could not be consumed/);
  });
});
