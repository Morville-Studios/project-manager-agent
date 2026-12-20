// Trusted broker core. No CLI, listener, model tools, or token-returning API.
// Live deployment is gated on independent authorization and a reviewed service identity.
import { createPrivateKey, sign } from 'node:crypto';

export const brokerConfig = Object.freeze({
  appId: 6264319,
  appSlug: 'morville-agent-developer',
  botUserId: 370236166,
  botLogin: 'morville-agent-developer[bot]',
  org: 'Morville-Studios',
  repo: 'Morville-Studios/project-manager-agent',
  repoId: 1499961954
});
const { appId, appSlug, org, repo, repoId } = brokerConfig;
const endpoint = 'https://api.github.com';
const apiVersion = '2022-11-28';
const tokenPattern = /^ghs_[A-Za-z0-9_.-]{10,16000}$/;
const permissions = Object.freeze({ issues: 'read' });
export class BrokerError extends Error {}
export function deny(reason) { throw new BrokerError(reason); }

function appJwt(pem, now) {
  try {
    const key = createPrivateKey(pem);
    if (key.asymmetricKeyType !== 'rsa' || (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048)
      deny('Developer App signing key must be RSA with at least 2048 bits.');
    const seconds = Math.floor(now / 1000);
    const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
    const input = encode({ alg: 'RS256', typ: 'JWT' }) + '.' + encode({ iat: seconds - 60, exp: seconds + 540, iss: String(appId) });
    return input + '.' + sign('RSA-SHA256', Buffer.from(input), key).toString('base64url');
  } catch (error) { if (error instanceof BrokerError) throw error; deny('Developer App signing key could not be loaded.'); }
}

/**
 * @typedef {(method: 'GET' | 'POST' | 'DELETE', path: string, credential: string, body?: unknown) => Promise<any>} BrokerRequest
 */

const maxErrorBodyBytes = 4096;
const safeErrorAllowlist = new Map([
  ['Resource not accessible by integration', 'permission_denied (Resource not accessible by integration)'],
  ['The permissions requested are not granted to this installation.', 'installation_permissions_not_granted (The permissions requested are not granted to this installation.)'],
  ['Bad credentials', 'authentication_failed (Bad credentials)'],
  ['Not Found', 'not_found (Not Found)'],
  ['Validation Failed', 'validation_failed (Validation Failed)']
]);

function fixedEndpointTemplate(path) {
  const base = path.split('?')[0];
  if (base === '/app') return '/app';
  if (base === '/repos/' + repo + '/installation') return '/repos/.../installation';
  if (/^\/app\/installations\/\d+\/access_tokens$/.test(base)) return '/app/installations/{installationId}/access_tokens';
  if (base === '/installation/repositories') return '/installation/repositories';
  if (base === '/installation/token') return '/installation/token';
  if (/^\/repos\/Morville-Studios\/project-manager-agent\/issues\/\d+$/.test(base)) return '/repos/.../issues/{issueNumber}';
  if (/^\/repos\/Morville-Studios\/project-manager-agent\/issues\/\d+\/comments$/.test(base)) return '/repos/.../issues/{issueNumber}/comments';
  return '/unknown';
}

function classifyRemoteErrorMessage(raw) {
  if (typeof raw !== 'string') return 'unrecognized_remote_error';
  const normalized = raw.replace(/\s+/g, ' ').trim();
  const exact = safeErrorAllowlist.get(normalized);
  if (exact) return exact;
  if (normalized.startsWith('API rate limit exceeded')) return 'rate_limited';
  return 'unrecognized_remote_error';
}

async function readBoundedBody(response, limitBytes) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  let size = 0;
  const chunks = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limitBytes) {
        if (limitBytes === maxErrorBodyBytes) break;
        deny('Broker response exceeded size limit.');
      }
      chunks.push(Buffer.from(value));
    }
  } finally { await reader.cancel().catch(() => {}); }
  return Buffer.concat(chunks).toString('utf8');
}

export async function githubRequest(method, path, credential, body) {
  // Internal fixed-path API only. No user/model supplied URL or arbitrary proxy.
  if (!/^\/(?:app|repos\/Morville-Studios\/project-manager-agent|installation)(?:\/|$)/.test(path))
    deny('Unexpected broker endpoint.');
  const template = fixedEndpointTemplate(path);
  let response;
  try {
    response = await fetch(endpoint + path, { method, redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': apiVersion,
        Authorization: 'Bearer ' + credential, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  } catch (error) {
    if (error instanceof BrokerError) throw error;
    const kind = error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 'timeout' : 'network_error';
    deny('GitHub broker request failed (' + kind + ') on ' + method + ' ' + template + '.');
  }
  if (!response.ok) {
    let category = 'unrecognized_remote_error';
    try {
      const rawErr = await readBoundedBody(response, maxErrorBodyBytes);
      if (rawErr) {
        const parsed = JSON.parse(rawErr);
        category = classifyRemoteErrorMessage(parsed?.message);
      }
    } catch { /* ignore non-JSON or malformed error body */ }
    deny('GitHub broker request failed with HTTP ' + response.status + ' on ' + method + ' ' + template + ': ' + category + '.');
  }
  if (method === 'DELETE') {
    if (response.status !== 204) deny('Token revocation did not return the expected status.');
    return null;
  }
  if (!response.body) deny('Missing broker response.');
  return JSON.parse(await readBoundedBody(response, 1024 * 1024));
}

function verifyApp(app) {
  if (app?.id !== appId || app.slug !== appSlug || app.owner?.login !== org || app.owner?.type !== 'Organization')
    deny('Unexpected GitHub App identity or owner.');
}
function verifyInstallation(installation) {
  if (!Number.isSafeInteger(installation?.id) || installation.id <= 0 || installation.app_id !== appId ||
      installation.account?.login !== org || installation.account?.type !== 'Organization' ||
      installation.repository_selection !== 'selected' || installation.suspended_at !== null)
    deny('Unexpected, suspended, or unrestricted App installation.');
  return installation.id;
}
function verifyTokenResponse(result, now, expectedPermissions) {
  const expires = typeof result?.expires_at === 'string' ? Date.parse(result.expires_at) : NaN;
  if (!Number.isFinite(expires) || expires <= now || expires > now + 65 * 60 * 1000)
    deny('Unexpected installation token expiry.');
  const p = result?.permissions;
  const expectedKeys = Object.keys(expectedPermissions);
  if (!p || expectedKeys.some(k => p[k] !== expectedPermissions[k]) ||
      Object.keys(p).some(k => !expectedKeys.includes(k)))
    deny('Installation token permission scope is not exact.');
}
function verifyRepositories(result) {
  if (result?.total_count !== 1 || result.repositories?.length !== 1 ||
      result.repositories[0].id !== repoId || result.repositories[0].full_name !== repo)
    deny('Installation token repository scope is not exact.');
}

/**
 * Verifies App identity, selected-repository installation, and an accepted installation permission
 * via App JWT without minting any installation access token.
 *
 * @param {string | Buffer} key
 * @param {string} permissionName
 * @param {'read' | 'write'} expectedLevel
 * @param {BrokerRequest} [request]
 * @param {number} [now]
 */
export async function verifyInstallationPermission(key, permissionName, expectedLevel, request = githubRequest, now = Date.now()) {
  const jwt = appJwt(key, now);
  verifyApp(await request('GET', '/app', jwt));
  const installation = await request('GET', '/repos/' + repo + '/installation', jwt);
  const installationId = verifyInstallation(installation);
  const actualLevel = installation?.permissions?.[permissionName];
  if (actualLevel !== expectedLevel) {
    deny('Installation does not have accepted ' + permissionName + ':' + expectedLevel + ' permission.');
  }
  return { installationId, permissionName, level: actualLevel };
}

/**
 * Mints a single-repository, exact-permission installation token and verifies its scope.
 * Never returns the token outside the trusted broker module.
 *
 * @param {string | Buffer} key
 * @param {Record<string, 'read' | 'write'>} requestedPermissions
 * @param {Record<string, 'read' | 'write'>} expectedPermissions
 * @param {BrokerRequest} [request]
 * @param {number} [now]
 */
export async function mintVerifiedToken(key, requestedPermissions, expectedPermissions, request = githubRequest, now = Date.now()) {
  const jwt = appJwt(key, now);
  verifyApp(await request('GET', '/app', jwt));
  const installationId = verifyInstallation(await request('GET', '/repos/' + repo + '/installation', jwt));
  const minted = await request('POST', '/app/installations/' + installationId + '/access_tokens', jwt,
    { repository_ids: [repoId], permissions: requestedPermissions });
  if (typeof minted?.token !== 'string' || !tokenPattern.test(minted.token)) deny('No recognizable installation token response.');
  const token = minted.token;
  try {
    verifyTokenResponse(minted, now, expectedPermissions);
    verifyRepositories(await request('GET', '/installation/repositories?per_page=2', token));
    return { token, installationId };
  } catch (error) {
    let revocationFailed = false;
    try { await revokeToken(token, request); }
    catch { revocationFailed = true; }
    if (revocationFailed) {
      deny('Installation token revocation failed; treat token as live until expiry and escalate.');
    }
    throw error;
  }
}

/**
 * @param {string} token
 * @param {BrokerRequest} [request]
 */
export async function revokeToken(token, request = githubRequest) {
  await request('DELETE', '/installation/token', token);
}

/**
 * First live activation will verify a fixed public issue using a short-lived read-only token.
 * No token or JWT is returned. The caller must be a trusted service, not an AI worker.
 * Real keys and live service deployment are not authorized by this module.
 *
 * @param {string | Buffer} key
 * @param {BrokerRequest} [request]
 * @param {number} [now]
 */
export async function verifyDeveloperInstallation(key, request = githubRequest, now = Date.now()) {
  let token;
  let result;
  let failure;
  try {
    const minted = await mintVerifiedToken(key, permissions, { issues: 'read', metadata: 'read' }, request, now);
    token = minted.token;
    const issue = await request('GET', '/repos/' + repo + '/issues/24', token);
    if (issue?.id !== 7081846613 || issue.number !== 24 || issue.pull_request) deny('Unexpected read-only pilot issue response.');
    result = { appId, installationId: minted.installationId, repoId, issue: 24, tokenRevoked: true };
  } catch (error) {
    failure = error instanceof BrokerError ? error : new BrokerError('Credential broker verification failed; inspect trusted service status.');
  } finally {
    if (token) {
      try { await revokeToken(token, request); }
      catch { failure = new BrokerError('Installation token revocation failed; treat token as live until expiry and escalate.'); }
      token = undefined;
    }
  }
  if (failure) throw failure;
  if (!result) deny('No broker verification result.');
  return result;
}
