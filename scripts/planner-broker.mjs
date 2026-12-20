// Dedicated Planner App broker for Organization Project #1 reads & field updates (#39, #54, GOV-008, SEC-003).
// Only `morville-agent-planner` may read or mutate Project #1 columns/assignments; tokens are minted
// per-operation (organization_projects: read|write), never returned to AI workers, and always revoked.
import { createPrivateKey, sign } from 'node:crypto';
import { BrokerError, deny, revokeToken } from './credential-broker.mjs';

export const plannerBrokerConfig = Object.freeze({
  appSlug: 'morville-agent-planner',
  org: 'Morville-Studios',
  projectNumber: 1,
  repo: 'Morville-Studios/project-manager-agent',
  repoId: 1499961954
});

const endpoint = 'https://api.github.com';
const apiVersion = '2022-11-28';
const tokenPattern = /^ghs_[A-Za-z0-9_.-]{10,16000}$/;

function signPlannerJwt(pem, appId, now) {
  if (!Number.isSafeInteger(appId) || appId <= 0) deny('Valid numeric Planner appId is required.');
  try {
    const key = createPrivateKey(pem);
    if (key.asymmetricKeyType !== 'rsa' || (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048)
      deny('Planner App signing key must be RSA >= 2048 bits.');
    const seconds = Math.floor(now / 1000);
    const encode = v => Buffer.from(JSON.stringify(v)).toString('base64url');
    const input = encode({ alg: 'RS256', typ: 'JWT' }) + '.' + encode({ iat: seconds - 60, exp: seconds + 540, iss: String(appId) });
    return input + '.' + sign('RSA-SHA256', Buffer.from(input), key).toString('base64url');
  } catch (err) {
    if (err instanceof BrokerError) throw err;
    deny('Planner App signing key could not be loaded.');
  }
}

export async function plannerGithubRequest(method, path, credential, body) {
  if (!/^\/(?:app|orgs\/Morville-Studios\/installation|app\/installations\/\d+\/access_tokens|installation\/token|graphql)(?:$|\?)/.test(path)) {
    deny('Disallowed endpoint for Planner broker: ' + path);
  }
  let response;
  try {
    response = await fetch(endpoint + path, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': apiVersion,
        Authorization: 'Bearer ' + credential,
        'Content-Type': 'application/json'
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
  } catch (error) {
    if (error instanceof BrokerError) throw error;
    deny(`Planner broker HTTP request failed (${error?.name ?? 'network_error'}).`);
  }
  if (!response.ok) {
    deny(`Planner broker HTTP ${response.status} on ${method} ${path.split('?')[0]}.`);
  }
  if (method === 'DELETE') {
    if (response.status !== 204) deny('Planner token revocation did not return HTTP 204.');
    return null;
  }
  return JSON.parse(await response.text());
}

async function mintPlannerToken(key, { appId, appSlug = plannerBrokerConfig.appSlug, level = 'read' }, request = plannerGithubRequest, now = Date.now()) {
  if (level !== 'read' && level !== 'write') deny('Planner token permission level must be read or write.');
  const jwt = signPlannerJwt(key, appId, now);
  const app = await request('GET', '/app', jwt);
  if (app?.id !== appId || app.slug !== appSlug || app.owner?.login !== plannerBrokerConfig.org || app.owner?.type !== 'Organization') {
    deny('Unexpected Planner App identity or organization owner.');
  }
  const inst = await request('GET', `/orgs/${plannerBrokerConfig.org}/installation`, jwt);
  if (!Number.isSafeInteger(inst?.id) || inst.id <= 0 || inst.app_id !== appId || inst.suspended_at !== null) {
    deny('Unexpected or suspended Planner App installation.');
  }
  const requested = { organization_projects: level };
  const minted = await request('POST', `/app/installations/${inst.id}/access_tokens`, jwt, { permissions: requested });
  if (typeof minted?.token !== 'string' || !tokenPattern.test(minted.token)) {
    deny('Planner installation token minting returned invalid response.');
  }
  const perms = minted?.permissions;
  if (!perms || perms.organization_projects !== level || Object.keys(perms).some(k => k !== 'organization_projects')) {
    try { await revokeToken(minted.token, request); } catch { deny('Planner token revocation failed after scope mismatch.'); }
    deny('Minted Planner token permission scope is not exact.');
  }
  return { token: minted.token, installationId: inst.id };
}

export const project1ReadQuery = `query($org:String!, $num:Int!) {
  organization(login:$org) {
    projectV2(number:$num) {
      id title
      fields(first:20) {
        nodes { ... on ProjectV2SingleSelectField { id name options { id name } } }
      }
      items(first:50) {
        nodes {
          id
          fieldValues(first:12) {
            nodes { ... on ProjectV2ItemFieldSingleSelectValue { name field { ... on ProjectV2FieldCommon { name } } } }
          }
          content { ... on Issue { number title url state } }
        }
      }
    }
  }
}`;

export const project1UpdateMutation = `mutation($p:ID!,$i:ID!,$f:ID!,$v:String!) {
  updateProjectV2ItemFieldValue(input:{projectId:$p,itemId:$i,fieldId:$f,value:{singleSelectOptionId:$v}}) {
    projectV2Item { id }
  }
}`;

/**
 * Reads Organization Project #1 via scoped Planner App installation token and revokes token in finally.
 */
export async function readProject1ViaPlannerApp(key, { appId, appSlug }, request = plannerGithubRequest, now = Date.now()) {
  let token;
  let failure;
  let project;
  try {
    const minted = await mintPlannerToken(key, { appId, appSlug, level: 'read' }, request, now);
    token = minted.token;
    const res = await request('POST', '/graphql', token, {
      query: project1ReadQuery,
      variables: { org: plannerBrokerConfig.org, num: plannerBrokerConfig.projectNumber }
    });
    project = res?.data?.organization?.projectV2;
    if (!project?.id) deny('Project #1 not returned from GraphQL via Planner App.');
  } catch (err) {
    failure = err instanceof BrokerError ? err : new BrokerError(err?.message ?? 'Planner Project #1 read failed.');
  } finally {
    if (token) {
      try { await revokeToken(token, request); }
      catch { failure = new BrokerError('Planner token revocation failed; treat token as live until expiry.'); }
      token = undefined;
    }
  }
  if (failure) throw failure;
  return { project, tokenRevoked: true, authSource: 'planner_app_broker' };
}

/**
 * Updates pinned Project #1 single-select fields via scoped Planner App write token and revokes immediately.
 */
export async function updateProject1FieldsViaPlannerApp(key, { appId, appSlug, projectId, itemId, updates }, request = plannerGithubRequest, now = Date.now()) {
  if (!projectId || !itemId || !Array.isArray(updates) || updates.length === 0)
    deny('Valid projectId, itemId, and non-empty updates are required.');
  let token;
  let failure;
  let updatedCount = 0;
  try {
    const minted = await mintPlannerToken(key, { appId, appSlug, level: 'write' }, request, now);
    token = minted.token;
    for (const u of updates) {
      if (!u?.fieldId || !u?.optionId) deny('Each update requires fieldId and optionId.');
      const res = await request('POST', '/graphql', token, {
        query: project1UpdateMutation,
        variables: { p: projectId, i: itemId, f: u.fieldId, v: u.optionId }
      });
      if (!res?.data?.updateProjectV2ItemFieldValue?.projectV2Item?.id) {
        deny('Project #1 field mutation did not return updated item ID.');
      }
      updatedCount += 1;
    }
  } catch (err) {
    failure = err instanceof BrokerError ? err : new BrokerError(err?.message ?? 'Planner Project #1 mutation failed.');
  } finally {
    if (token) {
      try { await revokeToken(token, request); }
      catch { failure = new BrokerError('Planner token revocation failed; treat token as live until expiry.'); }
      token = undefined;
    }
  }
  if (failure) throw failure;
  return { updatedCount, tokenRevoked: true, authSource: 'planner_app_broker' };
}
