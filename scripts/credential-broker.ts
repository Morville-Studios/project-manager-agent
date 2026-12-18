// Trusted broker core. No CLI, listener, model tools, or token-returning API.
// Live deployment is gated on independent authorization and a reviewed service identity.
import { createPrivateKey, sign } from 'node:crypto';

const appId = 6264319;
const appSlug = 'morville-agent-developer';
const org = 'Morville-Studios';
const repo = org + '/project-manager-agent';
const repoId = 1499961954;
const endpoint = 'https://api.github.com';
const apiVersion = '2022-11-28';
const tokenPattern = /^ghs_[A-Za-z0-9_.-]{10,16000}$/;
const permissions = { issues: 'read' } as const;
export class BrokerError extends Error {}
function deny(reason: string): never { throw new BrokerError(reason); }

function appJwt(pem: string | Buffer, now: number) {
  try {
    const key = createPrivateKey(pem);
    if (key.asymmetricKeyType !== 'rsa' || (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048)
      deny('Developer App signing key must be RSA with at least 2048 bits.');
    const seconds = Math.floor(now / 1000);
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const input = encode({ alg: 'RS256', typ: 'JWT' }) + '.' + encode({ iat: seconds - 60, exp: seconds + 540, iss: String(appId) });
    return input + '.' + sign('RSA-SHA256', Buffer.from(input), key).toString('base64url');
  } catch (error) { if (error instanceof BrokerError) throw error; deny('Developer App signing key could not be loaded.'); }
}

export type BrokerRequest = (method: 'GET' | 'POST' | 'DELETE', path: string, credential: string, body?: unknown) => Promise<any>;

async function githubRequest(method: 'GET' | 'POST' | 'DELETE', path: string, credential: string, body?: unknown) {
  // Internal fixed-path API only. No user/model supplied URL or arbitrary proxy.
  if (!/^\/(?:app|repos\/Morville-Studios\/project-manager-agent|installation)(?:\/|$)/.test(path))
    deny('Unexpected broker endpoint.');
  const response = await fetch(endpoint + path, { method, redirect: 'error', signal: AbortSignal.timeout(15000),
    headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': apiVersion,
      Authorization: 'Bearer ' + credential, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  if (!response.ok) deny('GitHub broker request failed with HTTP ' + response.status + '.');
  if (method === 'DELETE') {
    if (response.status !== 204) deny('Token revocation did not return the expected status.');
    return null;
  }
  if (!response.body) deny('Missing broker response.');
  const reader = response.body.getReader();
  let size = 0;
  const chunks: Buffer[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 1024 * 1024) deny('Broker response exceeded size limit.');
      chunks.push(Buffer.from(value));
    }
  } finally { await reader.cancel().catch(() => {}); }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function verifyApp(app: any) {
  if (app?.id !== appId || app.slug !== appSlug || app.owner?.login !== org || app.owner?.type !== 'Organization')
    deny('Unexpected GitHub App identity or owner.');
}
function verifyInstallation(installation: any) {
  if (!Number.isSafeInteger(installation?.id) || installation.id <= 0 || installation.app_id !== appId ||
      installation.account?.login !== org || installation.account?.type !== 'Organization' ||
      installation.repository_selection !== 'selected' || installation.suspended_at !== null)
    deny('Unexpected, suspended, or unrestricted App installation.');
  return installation.id as number;
}
function verifyTokenResponse(result: any, now: number) {
  const expires = typeof result?.expires_at === 'string' ? Date.parse(result.expires_at) : NaN;
  if (!Number.isFinite(expires) || expires <= now || expires > now + 65 * 60 * 1000)
    deny('Unexpected installation token expiry.');
  const p = result?.permissions;
  if (!p || p.issues !== 'read' || p.metadata !== 'read' ||
      Object.keys(p).some(k => !['issues', 'metadata'].includes(k)))
    deny('Installation token permission scope is not read-only and exact.');
}
function verifyRepositories(result: any) {
  if (result?.total_count !== 1 || result.repositories?.length !== 1 ||
      result.repositories[0].id !== repoId || result.repositories[0].full_name !== repo)
    deny('Installation token repository scope is not exact.');
}

/**
 * First live activation will verify a fixed public issue using a short-lived read-only token.
 * No token or JWT is returned. The caller must be a trusted service, not an AI worker.
 * Real keys and live service deployment are not authorized by this module.
 */
export async function verifyDeveloperInstallation(key: string | Buffer, request: BrokerRequest = githubRequest, now = Date.now()) {
  let token: string | undefined;
  let result: { appId: number; installationId: number; repoId: number; issue: number; tokenRevoked: true } | undefined;
  let failure: BrokerError | undefined;
  try {
    const jwt = appJwt(key, now);
    verifyApp(await request('GET', '/app', jwt));
    const installationId = verifyInstallation(await request('GET', '/repos/' + repo + '/installation', jwt));
    const minted = await request('POST', '/app/installations/' + installationId + '/access_tokens', jwt,
      { repository_ids: [repoId], permissions });
    if (typeof minted?.token !== 'string' || !tokenPattern.test(minted.token)) deny('No recognizable installation token response.');
    token = minted.token;
    verifyTokenResponse(minted, now);
    verifyRepositories(await request('GET', '/installation/repositories?per_page=2', token));
    const issue = await request('GET', '/repos/' + repo + '/issues/24', token);
    if (issue?.id !== 7081846613 || issue.number !== 24 || issue.pull_request) deny('Unexpected read-only pilot issue response.');
    result = { appId, installationId, repoId, issue: 24, tokenRevoked: true };
  } catch (error) {
    failure = error instanceof BrokerError ? error : new BrokerError('Credential broker verification failed; inspect trusted service status.');
  } finally {
    if (token) {
      try { await request('DELETE', '/installation/token', token); }
      catch { failure = new BrokerError('Installation token revocation failed; treat token as live until expiry and escalate.'); }
      token = undefined;
    }
  }
  if (failure) throw failure;
  if (!result) deny('No broker verification result.');
  return result;
}
