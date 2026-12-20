import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSec002AuthServer } from '../scripts/sec002-auth-server.mjs';
import { parseAuthenticatorData } from '../scripts/webauthn-cbor.mjs';

function encodeCborBytes(buf) {
  if (buf.length < 24) return Buffer.concat([Buffer.from([0x40 | buf.length]), buf]);
  if (buf.length < 256) return Buffer.concat([Buffer.from([0x58, buf.length]), buf]);
  const hdr = Buffer.alloc(3);
  hdr[0] = 0x59;
  hdr.writeUInt16BE(buf.length, 1);
  return Buffer.concat([hdr, buf]);
}

function encodeCborText(str) {
  const b = Buffer.from(str, 'utf8');
  return Buffer.concat([Buffer.from([0x60 | b.length]), b]);
}

function buildEs256AttestationObject({ rpId, credentialIdBuf, publicKeyPem, signCount = 1, uv = true, be = true }) {
  const spkiDer = Buffer.from(
    publicKeyPem.replace(/-----BEGIN PUBLIC KEY-----|-----END PUBLIC KEY-----|\s+/g, ''),
    'base64'
  );
  // Standard P-256 SPKI last 65 bytes are 0x04 || x(32) || y(32)
  const rawPoint = spkiDer.subarray(spkiDer.length - 65);
  assert.equal(rawPoint[0], 0x04);
  const x = rawPoint.subarray(1, 33);
  const y = rawPoint.subarray(33, 65);

  // CBOR map: { 1: 2 (EC2), 3: -7 (ES256), -1: 1 (P-256), -2: x, -3: y }
  const coseKey = Buffer.concat([
    Buffer.from([0xa5]),
    Buffer.from([0x01, 0x02]),
    Buffer.from([0x03, 0x26]), // -7 -> major 1 arg 6
    Buffer.from([0x20, 0x01]), // -1 -> 1
    Buffer.from([0x21]), encodeCborBytes(x),
    Buffer.from([0x22]), encodeCborBytes(y)
  ]);

  const rpIdHash = createHash('sha256').update(rpId, 'utf8').digest();
  const flags = 0x01 | (uv ? 0x04 : 0) | (be ? 0x08 : 0) | 0x40;
  const fixed = Buffer.alloc(55);
  rpIdHash.copy(fixed, 0);
  fixed[32] = flags;
  fixed.writeUInt32BE(signCount, 33);
  fixed.writeUInt16BE(credentialIdBuf.length, 53);
  const authData = Buffer.concat([fixed, credentialIdBuf, coseKey]);

  // CBOR map { "fmt": "none", "attStmt": {}, "authData": bstr }
  return Buffer.concat([
    Buffer.from([0xa3]),
    encodeCborText('fmt'), encodeCborText('none'),
    encodeCborText('attStmt'), Buffer.from([0xa0]),
    encodeCborText('authData'), encodeCborBytes(authData)
  ]);
}

function buildAssertionAuthData({ rpId, signCount, uv = true }) {
  const rpIdHash = createHash('sha256').update(rpId, 'utf8').digest();
  const buf = Buffer.alloc(37);
  rpIdHash.copy(buf, 0);
  buf[32] = 0x01 | (uv ? 0x04 : 0);
  buf.writeUInt32BE(signCount, 33);
  return buf;
}

test('SEC-002 WebAuthn HTTP server handles enrollment, ES256 approval, origin checks, and atomic consumption', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pma-auth-srv-'));
  chmodSync(dir, 0o700);
  const dbPath = join(dir, 'auth.sqlite');
  const srv = createSec002AuthServer({ dbPath, rpId: 'localhost' });
  const addr = await srv.listen(0);
  const baseUrl = `http://localhost:${addr.port}`;

  try {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const pubPem = publicKey.export({ format: 'pem', type: 'spki' });
    const credIdBuf = Buffer.from('test-device-cred-1');
    const credId = credIdBuf.toString('base64url');

    // 1. UI + cross-origin guard
    const htmlRes = await fetch(baseUrl + '/');
    assert.equal(htmlRes.status, 200);
    assert.ok((await htmlRes.text()).includes('AI-BOX SEC-002 Owner Authorization'));

    const csrfRes = await fetch(baseUrl + '/api/enroll/options', {
      method: 'POST',
      headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' },
      body: '{}'
    });
    assert.equal(csrfRes.status, 403);

    // 2. Enroll ES256 passkey using real W3C CBOR attestationObject
    const optRes = await fetch(baseUrl + '/api/enroll/options', {
      method: 'POST',
      headers: { Origin: baseUrl, 'Content-Type': 'application/json' },
      body: '{}'
    });
    const enrollOpts = await optRes.json();
    const clientDataReg = Buffer.from(JSON.stringify({
      type: 'webauthn.create',
      challenge: enrollOpts.challenge,
      origin: baseUrl
    })).toString('base64url');
    const attObj = buildEs256AttestationObject({
      rpId: 'localhost',
      credentialIdBuf: credIdBuf,
      publicKeyPem: pubPem,
      signCount: 1
    }).toString('base64url');

    const enrollVerify = await fetch(baseUrl + '/api/enroll/verify', {
      method: 'POST',
      headers: { Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        enrollmentId: enrollOpts.enrollmentId,
        response: { clientDataJSON: clientDataReg, attestationObject: attObj }
      })
    });
    assert.equal(enrollVerify.status, 200);
    assert.equal((await enrollVerify.json()).credentialId, credId);

    // Verify parseAuthenticatorData caught UV & RP hash directly too
    const parsedCheck = parseAuthenticatorData(buildAssertionAuthData({ rpId: 'localhost', signCount: 2 }), 'localhost');
    assert.equal(parsedCheck.userVerified, true);

    // 3. Propose action-bound authorization grant
    const action = { operation: 'submit_coordinated_milestone', issueNumber: 54, commitSha: 'abc123' };
    const reqRes = await fetch(baseUrl + '/api/authorize/request', {
      method: 'POST',
      headers: { Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ authId: 'auth-54-http', action })
    });
    assert.equal(reqRes.status, 201);

    const authOptRes = await fetch(baseUrl + '/api/authorize/options', {
      method: 'POST',
      headers: { Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ authId: 'auth-54-http' })
    });
    const authOpts = await authOptRes.json();

    // 4. Sign WebAuthn assertion (authData || sha256(clientDataJSON))
    const clientDataGetBuf = Buffer.from(JSON.stringify({
      type: 'webauthn.get',
      challenge: authOpts.challenge,
      origin: baseUrl
    }));
    const authDataGet = buildAssertionAuthData({ rpId: 'localhost', signCount: 2 });
    const signedData = Buffer.concat([authDataGet, createHash('sha256').update(clientDataGetBuf).digest()]);
    const sig = sign('sha256', signedData, privateKey).toString('base64url');

    const verifyRes = await fetch(baseUrl + '/api/authorize/verify', {
      method: 'POST',
      headers: { Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        authId: 'auth-54-http',
        credentialId: credId,
        response: {
          clientDataJSON: clientDataGetBuf.toString('base64url'),
          authenticatorData: authDataGet.toString('base64url'),
          signature: sig
        }
      })
    });
    assert.equal(verifyRes.status, 200);
    assert.equal((await verifyRes.json()).status, 'approved');

    // 5. Consume atomically once; reject tampered scope & replay
    const badScope = await fetch(baseUrl + '/api/authorize/consume', {
      method: 'POST',
      headers: { Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ authId: 'auth-54-http', action: { ...action, commitSha: 'tampered' }, callerId: 'pm-coord' })
    });
    assert.equal(badScope.status, 400);

    const goodConsume = await fetch(baseUrl + '/api/authorize/consume', {
      method: 'POST',
      headers: { Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ authId: 'auth-54-http', action, callerId: 'pm-coord' })
    });
    assert.equal(goodConsume.status, 200);
    assert.equal((await goodConsume.json()).consumed, true);

    const replay = await fetch(baseUrl + '/api/authorize/consume', {
      method: 'POST',
      headers: { Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ authId: 'auth-54-http', action, callerId: 'pm-coord' })
    });
    assert.equal(replay.status, 400);
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
