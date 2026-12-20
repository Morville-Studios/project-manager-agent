// SEC-002 WebAuthn passkey action-binding and atomic SQLite authorization core (issue #37).
// Uses Node.js built-in node:sqlite (DatabaseSync, WAL mode) and node:crypto.
// Enforces canonical actionHash, WebAuthn challenge commitment, UV=1, signCount monotonicity,
// device revocation, and single-use atomic UPDATE ... RETURNING consumption.
import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';
import { chmodSync, lstatSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export class AuthError extends Error {}
function deny(reason) { throw new AuthError(reason); }

function assertProtectedDbPath(dbPath) {
  if (typeof dbPath !== 'string' || !dbPath.length) deny('Protected dbPath is required.');
  const dir = dirname(dbPath);
  const uid = process.getuid ? process.getuid() : null;
  let dirInfo;
  try { dirInfo = lstatSync(dir); } catch { deny('Auth database directory does not exist.'); }
  if (!dirInfo.isDirectory() || (dirInfo.mode & 0o022) !== 0)
    deny('Auth database directory must be non-symlink and not group/world-writable.');
  if (uid !== null && dirInfo.uid !== uid && dirInfo.uid !== 0)
    deny('Auth database directory ownership is not trusted.');

  try {
    const fileInfo = lstatSync(dbPath);
    if (!fileInfo.isFile() || (fileInfo.mode & 0o077) !== 0)
      deny('Auth database file must be a regular 0600 file.');
  } catch (error) {
    if (error?.code !== 'ENOENT') deny('Auth database metadata could not be inspected.');
  }
}

function openAuthDb(dbPath) {
  assertProtectedDbPath(dbPath);
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS owner_credentials (
      credential_id TEXT PRIMARY KEY,
      public_key_spki TEXT NOT NULL,
      sign_count INTEGER NOT NULL,
      backup_eligible INTEGER NOT NULL,
      status TEXT NOT NULL,
      enrolled_at INTEGER NOT NULL,
      revoked_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS authorizations (
      auth_id TEXT PRIMARY KEY,
      action_hash TEXT NOT NULL,
      scope_json TEXT NOT NULL,
      nonce TEXT NOT NULL,
      expected_challenge TEXT NOT NULL,
      status TEXT NOT NULL,
      credential_id TEXT,
      user_verified INTEGER NOT NULL DEFAULT 0,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      approved_at INTEGER,
      consumed_at INTEGER,
      consumed_by TEXT
    );
    CREATE TABLE IF NOT EXISTS audit_log (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      at INTEGER NOT NULL,
      event_type TEXT NOT NULL,
      auth_id TEXT,
      credential_id TEXT,
      detail TEXT NOT NULL
    );
  `);
  try { chmodSync(dbPath, 0o600); } catch { /* ignore if newly opened */ }
  return db;
}

export function canonicalizeAction(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalizeAction).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + canonicalizeAction(value[k])).join(',') + '}';
}

export function computeActionHash(action) {
  return createHash('sha256').update(canonicalizeAction(action), 'utf8').digest('hex');
}

export function computeBindingChallenge(actionHash, serverNonce) {
  return createHash('sha256')
    .update('SEC-002:v1:' + actionHash + ':' + serverNonce, 'utf8')
    .digest('base64url');
}

export function enrollOwnerCredential(dbPath, { credentialId, publicKeySpki, backupEligible = false, signCount = 0, now = Date.now() }) {
  if (typeof credentialId !== 'string' || !credentialId.trim()) deny('Valid credentialId is required.');
  if (typeof publicKeySpki !== 'string' || !publicKeySpki.includes('BEGIN PUBLIC KEY'))
    deny('Valid PEM SPKI publicKeySpki is required.');
  const db = openAuthDb(dbPath);
  try {
    db.prepare(`
      INSERT INTO owner_credentials (credential_id, public_key_spki, sign_count, backup_eligible, status, enrolled_at)
      VALUES (?, ?, ?, ?, 'active', ?)
    `).run(credentialId, publicKeySpki, signCount, backupEligible ? 1 : 0, now);
    db.prepare(`INSERT INTO audit_log (at, event_type, credential_id, detail) VALUES (?, 'credential_enrolled', ?, ?)`)
      .run(now, credentialId, 'backupEligible=' + Boolean(backupEligible));
    return { credentialId, status: 'active' };
  } finally { db.close(); }
}

export function revokeOwnerCredential(dbPath, { credentialId, now = Date.now() }) {
  const db = openAuthDb(dbPath);
  try {
    db.exec('BEGIN IMMEDIATE');
    const updated = db.prepare(`
      UPDATE owner_credentials SET status = 'revoked', revoked_at = ?
      WHERE credential_id = ? AND status = 'active'
    `).run(now, credentialId);
    if (updated.changes !== 1) deny('Active credential not found for revocation.');
    db.prepare(`
      UPDATE authorizations SET status = 'revoked'
      WHERE credential_id = ? AND status IN ('pending', 'approved')
    `).run(credentialId);
    db.prepare(`INSERT INTO audit_log (at, event_type, credential_id, detail) VALUES (?, 'credential_revoked', ?, 'Revoked credential and unconsumed grants')`)
      .run(now, credentialId);
    db.exec('COMMIT');
    return { credentialId, status: 'revoked' };
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw error;
  } finally { db.close(); }
}

export function proposeAuthorization(dbPath, { authId, action, ttlMs = 900_000, now = Date.now() }) {
  if (typeof authId !== 'string' || !authId.trim()) deny('Valid authId is required.');
  if (!action || typeof action !== 'object') deny('Action object is required.');
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1000 || ttlMs > 3600_000) deny('Invalid authorization TTL.');
  const scopeJson = canonicalizeAction(action);
  const actionHash = computeActionHash(action);
  const nonce = randomBytes(32).toString('base64url');
  const expectedChallenge = computeBindingChallenge(actionHash, nonce);
  const expiresAt = now + ttlMs;

  const db = openAuthDb(dbPath);
  try {
    db.prepare(`
      INSERT INTO authorizations (auth_id, action_hash, scope_json, nonce, expected_challenge, status, expires_at, created_at)
      VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)
    `).run(authId, actionHash, scopeJson, nonce, expectedChallenge, expiresAt, now);
    db.prepare(`INSERT INTO audit_log (at, event_type, auth_id, detail) VALUES (?, 'authorization_proposed', ?, ?)`)
      .run(now, authId, 'actionHash=' + actionHash.slice(0, 16));
    return { authId, actionHash, challenge: expectedChallenge, expiresAt };
  } finally { db.close(); }
}

export function approveAuthorization(dbPath, { authId, credentialId, clientDataChallenge, userVerified, signCount, signedData, signatureBase64Url, expectedRpId, actualRpId, expectedOrigin, actualOrigin, now = Date.now() }) {
  if (userVerified !== true) deny('WebAuthn userVerification (UV=1) is required.');
  if (expectedRpId && actualRpId !== expectedRpId) deny('WebAuthn rpID mismatch.');
  if (expectedOrigin && actualOrigin !== expectedOrigin) deny('WebAuthn origin mismatch.');

  const db = openAuthDb(dbPath);
  try {
    db.exec('BEGIN IMMEDIATE');
    const grant = db.prepare(`SELECT * FROM authorizations WHERE auth_id = ?`).get(authId);
    if (!grant) deny('Authorization grant not found.');
    if (grant.status !== 'pending') deny('Authorization grant is not pending.');
    if (grant.expires_at <= now) deny('Authorization grant expired.');
    if (clientDataChallenge !== grant.expected_challenge)
      deny('WebAuthn challenge does not match canonical actionHash binding.');

    const cred = db.prepare(`SELECT * FROM owner_credentials WHERE credential_id = ?`).get(credentialId);
    if (!cred || cred.status !== 'active') deny('Credential is missing or revoked.');
    if (!Number.isSafeInteger(signCount) || signCount < 0) deny('Invalid authenticator signCount.');
    if ((cred.sign_count > 0 || signCount > 0) && signCount <= cred.sign_count) {
      db.prepare(`INSERT INTO audit_log (at, event_type, auth_id, credential_id, detail) VALUES (?, 'sign_count_rollback_detected', ?, ?, ?)`)
        .run(now, authId, credentialId, 'prev=' + cred.sign_count + ' seen=' + signCount);
      db.exec('COMMIT');
      deny('Authenticator signCount rollback detected; potential cloned credential.');
    }

    const pubKey = createPublicKey(cred.public_key_spki);
    const sigAlg = pubKey.asymmetricKeyType === 'ec' ? 'sha256' : null;
    const sigOk = verify(sigAlg, Buffer.from(signedData), pubKey, Buffer.from(signatureBase64Url, 'base64url'));
    if (!sigOk) deny('Invalid WebAuthn assertion signature.');

    db.prepare(`UPDATE owner_credentials SET sign_count = ? WHERE credential_id = ?`).run(signCount, credentialId);
    db.prepare(`
      UPDATE authorizations SET status = 'approved', credential_id = ?, user_verified = 1, approved_at = ?
      WHERE auth_id = ? AND status = 'pending'
    `).run(credentialId, now, authId);
    db.prepare(`INSERT INTO audit_log (at, event_type, auth_id, credential_id, detail) VALUES (?, 'authorization_approved', ?, ?, ?)`)
      .run(now, authId, credentialId, 'UV=1 backupEligible=' + Boolean(cred.backup_eligible));
    db.exec('COMMIT');
    return { authId, status: 'approved', actionHash: grant.action_hash };
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw error;
  } finally { db.close(); }
}

/**
 * Atomically consumes an approved authorization grant exactly once for the exact canonical action.
 * Fails closed if expired, revoked, already consumed, or actionHash mismatches.
 */
export function consumeAuthorization(dbPath, { authId, action, callerId, now = Date.now() }) {
  if (typeof callerId !== 'string' || !callerId.trim()) deny('Trusted callerId is required.');
  const expectedHash = computeActionHash(action);
  const db = openAuthDb(dbPath);
  try {
    db.exec('BEGIN IMMEDIATE');
    const row = db.prepare(`
      UPDATE authorizations
      SET status = 'consumed', consumed_at = ?, consumed_by = ?
      WHERE auth_id = ? AND status = 'approved' AND action_hash = ? AND expires_at > ?
      RETURNING auth_id, scope_json, credential_id
    `).get(now, callerId, authId, expectedHash, now);

    if (!row) {
      db.prepare(`INSERT INTO audit_log (at, event_type, auth_id, detail) VALUES (?, 'authorization_denied', ?, ?)`)
        .run(now, authId, 'caller=' + callerId + ' hash=' + expectedHash.slice(0, 16));
      db.exec('COMMIT');
      deny('Authorization could not be consumed (missing, expired, revoked, replayed, or scope mismatch).');
    }

    db.prepare(`INSERT INTO audit_log (at, event_type, auth_id, credential_id, detail) VALUES (?, 'authorization_consumed', ?, ?, ?)`)
      .run(now, row.auth_id, row.credential_id, 'caller=' + callerId);
    db.exec('COMMIT');
    return { authId: row.auth_id, scope: JSON.parse(row.scope_json), credentialId: row.credential_id, consumed: true };
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw error;
  } finally { db.close(); }
}

export function listCredentials(dbPath) {
  const db = openAuthDb(dbPath);
  try {
    return db.prepare(`
      SELECT credential_id AS credentialId, sign_count AS signCount, backup_eligible AS backupEligible, status, enrolled_at AS enrolledAt, revoked_at AS revokedAt
      FROM owner_credentials ORDER BY enrolled_at DESC
    `).all().map(r => ({ ...r, backupEligible: Boolean(r.backupEligible) }));
  } finally { db.close(); }
}

export function listAuthorizations(dbPath, { status } = {}) {
  const db = openAuthDb(dbPath);
  try {
    const rows = status
      ? db.prepare(`SELECT auth_id, action_hash, scope_json, expected_challenge, status, credential_id, user_verified, expires_at, created_at, approved_at, consumed_at, consumed_by FROM authorizations WHERE status = ? ORDER BY created_at DESC`).all(status)
      : db.prepare(`SELECT auth_id, action_hash, scope_json, expected_challenge, status, credential_id, user_verified, expires_at, created_at, approved_at, consumed_at, consumed_by FROM authorizations ORDER BY created_at DESC`).all();
    return rows.map(r => ({
      authId: r.auth_id,
      actionHash: r.action_hash,
      scope: JSON.parse(r.scope_json),
      challenge: r.expected_challenge,
      status: r.status,
      credentialId: r.credential_id,
      userVerified: Boolean(r.user_verified),
      expiresAt: r.expires_at,
      createdAt: r.created_at,
      approvedAt: r.approved_at,
      consumedAt: r.consumed_at,
      consumedBy: r.consumed_by
    }));
  } finally { db.close(); }
}

export function getAuthorization(dbPath, authId) {
  const db = openAuthDb(dbPath);
  try {
    const r = db.prepare(`SELECT auth_id, action_hash, scope_json, expected_challenge, status, credential_id, user_verified, expires_at, created_at, approved_at, consumed_at, consumed_by FROM authorizations WHERE auth_id = ?`).get(authId);
    if (!r) return null;
    return {
      authId: r.auth_id,
      actionHash: r.action_hash,
      scope: JSON.parse(r.scope_json),
      challenge: r.expected_challenge,
      status: r.status,
      credentialId: r.credential_id,
      userVerified: Boolean(r.user_verified),
      expiresAt: r.expires_at,
      createdAt: r.created_at,
      approvedAt: r.approved_at,
      consumedAt: r.consumed_at,
      consumedBy: r.consumed_by
    };
  } finally { db.close(); }
}

export function listAuditEvents(dbPath, limit = 50) {
  const db = openAuthDb(dbPath);
  try {
    return db.prepare(`SELECT seq, at, event_type AS eventType, auth_id AS authId, credential_id AS credentialId, detail FROM audit_log ORDER BY seq DESC LIMIT ?`).all(limit);
  } finally { db.close(); }
}
