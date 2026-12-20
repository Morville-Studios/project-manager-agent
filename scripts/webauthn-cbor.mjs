// Minimal deterministic WebAuthn CBOR, authenticatorData, and COSE-to-SPKI helpers (issue #37, SEC-002).
// Uses only Node.js built-ins; supports ES256 (COSE alg -7 / P-256) and EdDSA (COSE alg -8 / Ed25519).
import { createHash, createPublicKey, timingSafeEqual } from 'node:crypto';

export class WebAuthnParseError extends Error {}
function fail(reason) { throw new WebAuthnParseError(reason); }

const maxCborDepth = 16;
const maxCborItems = 256;

function readUint(buf, offset, bytes) {
  if (offset + bytes > buf.length) fail('Unexpected end of CBOR buffer.');
  if (bytes === 1) return { value: buf[offset], next: offset + 1 };
  if (bytes === 2) return { value: buf.readUInt16BE(offset), next: offset + 2 };
  if (bytes === 4) return { value: buf.readUInt32BE(offset), next: offset + 4 };
  if (bytes === 8) {
    const big = buf.readBigUInt64BE(offset);
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) fail('CBOR integer exceeds safe integer bound.');
    return { value: Number(big), next: offset + 8 };
  }
  fail('Unsupported CBOR integer width.');
}

function readLengthArg(buf, offset, ai) {
  if (ai < 24) return { value: ai, next: offset };
  if (ai === 24) return readUint(buf, offset, 1);
  if (ai === 25) return readUint(buf, offset, 2);
  if (ai === 26) return readUint(buf, offset, 4);
  if (ai === 27) return readUint(buf, offset, 8);
  fail('Indefinite or reserved CBOR additional info is not supported.');
}

function decodeCborAt(buf, offset, depth, state) {
  if (depth > maxCborDepth) fail('CBOR nesting depth exceeded.');
  if (++state.items > maxCborItems) fail('CBOR item count exceeded.');
  if (offset >= buf.length) fail('Unexpected end of CBOR input.');

  const initial = buf[offset];
  const major = initial >> 5;
  const ai = initial & 0x1f;
  const { value: arg, next } = readLengthArg(buf, offset + 1, ai);

  if (major === 0) return { value: arg, next };
  if (major === 1) return { value: -1 - arg, next };
  if (major === 2) {
    if (next + arg > buf.length) fail('CBOR byte string out of bounds.');
    return { value: buf.subarray(next, next + arg), next: next + arg };
  }
  if (major === 3) {
    if (next + arg > buf.length) fail('CBOR text string out of bounds.');
    return { value: buf.subarray(next, next + arg).toString('utf8'), next: next + arg };
  }
  if (major === 4) {
    const arr = [];
    let cur = next;
    for (let i = 0; i < arg; i++) {
      const elem = decodeCborAt(buf, cur, depth + 1, state);
      arr.push(elem.value);
      cur = elem.next;
    }
    return { value: arr, next: cur };
  }
  if (major === 5) {
    const obj = new Map();
    let cur = next;
    for (let i = 0; i < arg; i++) {
      const k = decodeCborAt(buf, cur, depth + 1, state);
      const v = decodeCborAt(buf, k.next, depth + 1, state);
      obj.set(k.value, v.value);
      cur = v.next;
    }
    return { value: obj, next: cur };
  }
  if (major === 7) {
    if (ai === 20) return { value: false, next };
    if (ai === 21) return { value: true, next };
    if (ai === 22) return { value: null, next };
  }
  fail('Unsupported CBOR major type: ' + major);
}

export function decodeCbor(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0 || buffer.length > 65536)
    fail('Invalid CBOR buffer.');
  return decodeCborAt(buffer, 0, 0, { items: 0 });
}

const p256SpkiPrefix = Buffer.from('3059301306072a8648ce3d020106082a8648ce3d03010703420004', 'hex');
const ed25519SpkiPrefix = Buffer.from('302a300506032b6570032100', 'hex');

/**
 * Converts a parsed COSE Map into a validated SubjectPublicKeyInfo PEM string.
 * @param {Map<unknown, unknown>} cose
 */
export function coseKeyToSpkiPem(cose) {
  if (!(cose instanceof Map)) fail('COSE public key must be a CBOR map.');
  const kty = cose.get(1);
  const alg = cose.get(3);
  const crv = cose.get(-1);

  let der;
  if (kty === 2 && alg === -7 && crv === 1) {
    const x = cose.get(-2);
    const y = cose.get(-3);
    if (!Buffer.isBuffer(x) || x.length !== 32 || !Buffer.isBuffer(y) || y.length !== 32)
      fail('Invalid ES256 P-256 coordinate length.');
    der = Buffer.concat([p256SpkiPrefix, x, y]);
  } else if (kty === 1 && alg === -8 && crv === 6) {
    const x = cose.get(-2);
    if (!Buffer.isBuffer(x) || x.length !== 32) fail('Invalid Ed25519 public key length.');
    der = Buffer.concat([ed25519SpkiPrefix, x]);
  } else {
    fail('Unsupported COSE key algorithm/type (expected ES256 -7 or EdDSA -8).');
  }

  const keyObj = createPublicKey({ key: der, format: 'der', type: 'spki' });
  return keyObj.export({ format: 'pem', type: 'spki' });
}

/**
 * Parses raw WebAuthn authenticatorData bytes and verifies rpIdHash against expectedRpId.
 */
export function parseAuthenticatorData(authDataBuf, expectedRpId) {
  if (!Buffer.isBuffer(authDataBuf) || authDataBuf.length < 37)
    fail('AuthenticatorData is shorter than 37 bytes.');
  const rpIdHash = authDataBuf.subarray(0, 32);
  if (expectedRpId) {
    const expectedHash = createHash('sha256').update(expectedRpId, 'utf8').digest();
    if (!timingSafeEqual(rpIdHash, expectedHash)) fail('AuthenticatorData rpIdHash mismatch.');
  }
  const flags = authDataBuf[32];
  const userPresent = Boolean(flags & 0x01);
  const userVerified = Boolean(flags & 0x04);
  const backupEligible = Boolean(flags & 0x08);
  const backupState = Boolean(flags & 0x10);
  const attestedDataIncluded = Boolean(flags & 0x40);
  const signCount = authDataBuf.readUInt32BE(33);

  let credential = null;
  if (attestedDataIncluded) {
    if (authDataBuf.length < 55) fail('Truncated attested credential data.');
    const credIdLen = authDataBuf.readUInt16BE(53);
    const credStart = 55;
    const credEnd = credStart + credIdLen;
    if (credIdLen === 0 || credEnd >= authDataBuf.length) fail('Invalid attested credential ID length.');
    const credentialId = authDataBuf.subarray(credStart, credEnd).toString('base64url');
    const coseDecoded = decodeCborAt(authDataBuf.subarray(credEnd), 0, 0, { items: 0 });
    const publicKeySpki = coseKeyToSpkiPem(coseDecoded.value);
    credential = { credentialId, publicKeySpki };
  }

  return { userPresent, userVerified, backupEligible, backupState, signCount, credential };
}

/**
 * Parses registration clientDataJSON + attestationObject and extracts validated credential fields.
 */
export function verifyRegistrationAttestation({ clientDataJSONBase64Url, attestationObjectBase64Url, expectedChallenge, expectedOrigin, expectedRpId }) {
  const clientDataBuf = Buffer.from(clientDataJSONBase64Url, 'base64url');
  let clientData;
  try { clientData = JSON.parse(clientDataBuf.toString('utf8')); }
  catch { fail('Invalid registration clientDataJSON.'); }

  if (clientData.type !== 'webauthn.create') fail('Unexpected WebAuthn ceremony type for registration.');
  if (clientData.challenge !== expectedChallenge) fail('Registration WebAuthn challenge mismatch.');
  if (expectedOrigin && clientData.origin !== expectedOrigin) fail('Registration WebAuthn origin mismatch.');

  const attObj = decodeCbor(Buffer.from(attestationObjectBase64Url, 'base64url')).value;
  if (!(attObj instanceof Map) || !Buffer.isBuffer(attObj.get('authData')))
    fail('Invalid WebAuthn attestationObject.');

  const parsed = parseAuthenticatorData(attObj.get('authData'), expectedRpId);
  if (!parsed.userPresent || !parsed.userVerified)
    fail('Registration requires UP=1 and UV=1.');
  if (!parsed.credential) fail('Attested credential data missing in registration.');

  return {
    credentialId: parsed.credential.credentialId,
    publicKeySpki: parsed.credential.publicKeySpki,
    backupEligible: parsed.backupEligible,
    signCount: parsed.signCount
  };
}

/**
 * Parses WebAuthn assertion payload into inputs for SEC-002 approveAuthorization.
 */
export function verifyAssertionPayload({ clientDataJSONBase64Url, authenticatorDataBase64Url, expectedOrigin, expectedRpId }) {
  const clientDataBuf = Buffer.from(clientDataJSONBase64Url, 'base64url');
  let clientData;
  try { clientData = JSON.parse(clientDataBuf.toString('utf8')); }
  catch { fail('Invalid assertion clientDataJSON.'); }

  if (clientData.type !== 'webauthn.get') fail('Unexpected WebAuthn ceremony type for assertion.');
  if (expectedOrigin && clientData.origin !== expectedOrigin) fail('Assertion WebAuthn origin mismatch.');

  const authDataBuf = Buffer.from(authenticatorDataBase64Url, 'base64url');
  const parsed = parseAuthenticatorData(authDataBuf, expectedRpId);
  if (!parsed.userPresent) fail('Assertion requires UP=1.');

  const clientHash = createHash('sha256').update(clientDataBuf).digest();
  const signedData = Buffer.concat([authDataBuf, clientHash]);

  return {
    clientDataChallenge: clientData.challenge,
    actualOrigin: clientData.origin,
    actualRpId: expectedRpId,
    userVerified: parsed.userVerified,
    signCount: parsed.signCount,
    signedData
  };
}
