// Dedicated Planner App broker for Organization Project #1 reads & field updates (#39, #54, GOV-008, SEC-003).
// Only `morville-agent-planner` may read or mutate Project #1 columns/assignments; tokens are minted
// per-operation (organization_projects: read|write), never returned to AI workers, and always revoked.
import { createPrivateKey, sign } from 'node:crypto';
import { BrokerError, deny, revokeToken } from './credential-broker.mjs';

export const plannerBrokerConfig = Object.freeze({
  appId: 6262730,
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
  if (!/^\/(?:app|(?:orgs|users)\/[A-Za-z0-9_.-]{1,100}\/installation|app\/installations\/\d+\/access_tokens|installation\/token|graphql|repos\/[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}\/issues\/\d+\/comments)(?:$|\?)/.test(path)) {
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

async function mintPlannerToken(
  key,
  {
    appId = plannerBrokerConfig.appId,
    appSlug = plannerBrokerConfig.appSlug,
    org = plannerBrokerConfig.org,
    ownerType = 'org',
    repoId = plannerBrokerConfig.repoId,
    permissions = { organization_projects: 'read' }
  },
  request = plannerGithubRequest,
  now = Date.now()
) {
  if (!/^[A-Za-z0-9_.-]{1,100}$/.test(String(org))) deny('Invalid GitHub owner/org identifier.');
  const allowedEntries = Object.entries(permissions);
  if (allowedEntries.length !== 1 || !['organization_projects', 'issues'].includes(allowedEntries[0][0]) ||
      (allowedEntries[0][1] !== 'read' && allowedEntries[0][1] !== 'write')) {
    deny('Planner token supports only a single permission (organization_projects or issues: read|write).');
  }
  const [permName, permLevel] = allowedEntries[0];
  const jwt = signPlannerJwt(key, appId, now);
  const app = await request('GET', '/app', jwt);
  if (app?.id !== appId || (appSlug && app.slug !== appSlug) || (org === plannerBrokerConfig.org && (app.owner?.login !== org || app.owner?.type !== 'Organization'))) {
    deny('Unexpected Planner App identity or organization owner.');
  }
  const instPath = ownerType === 'user' ? `/users/${org}/installation` : `/orgs/${org}/installation`;
  const inst = await request('GET', instPath, jwt);
  if (!Number.isSafeInteger(inst?.id) || inst.id <= 0 || inst.app_id !== appId || inst.suspended_at !== null) {
    deny('Unexpected or suspended Planner App installation.');
  }
  const tokenBody = permName === 'issues' && Number.isSafeInteger(repoId) && repoId > 0
    ? { repository_ids: [repoId], permissions }
    : { permissions };
  const minted = await request('POST', `/app/installations/${inst.id}/access_tokens`, jwt, tokenBody);
  if (typeof minted?.token !== 'string' || !tokenPattern.test(minted.token)) {
    deny('Planner installation token minting returned invalid response.');
  }
  const perms = minted?.permissions;
  const extraKeys = perms ? Object.keys(perms).filter(k => k !== permName && !(permName === 'issues' && k === 'metadata' && perms[k] === 'read')) : [];
  if (!perms || perms[permName] !== permLevel || extraKeys.length > 0) {
    try { await revokeToken(minted.token, request); } catch { deny('Planner token revocation failed after scope mismatch.'); }
    deny('Minted Planner token permission scope is not exact.');
  }
  return { token: minted.token, installationId: inst.id };
}

export const project1ReadQuery = `query($org:String!, $num:Int!, $after:String) {
  organization(login:$org) {
    projectV2(number:$num) {
      id title
      fields(first:20) {
        nodes { ... on ProjectV2SingleSelectField { id name options { id name } } }
      }
      items(first:50, after:$after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          fieldValues(first:12) {
            nodes { ... on ProjectV2ItemFieldSingleSelectValue { name field { ... on ProjectV2FieldCommon { name } } } }
          }
          content {
            __typename
            ... on Issue { number title url state }
            ... on PullRequest { number title url state merged mergedAt }
          }
        }
      }
    }
  }
}`;

export const userProjectReadQuery = `query($owner:String!, $num:Int!, $after:String) {
  user(login:$owner) {
    projectV2(number:$num) {
      id title
      fields(first:20) {
        nodes { ... on ProjectV2SingleSelectField { id name options { id name } } }
      }
      items(first:50, after:$after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          fieldValues(first:12) {
            nodes { ... on ProjectV2ItemFieldSingleSelectValue { name field { ... on ProjectV2FieldCommon { name } } } }
          }
          content {
            __typename
            ... on Issue { number title url state }
            ... on PullRequest { number title url state merged mergedAt }
          }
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

async function withRevokedPlannerToken(key, tokenOpts, request, now, fn) {
  let token;
  let failure;
  let output;
  try {
    const minted = await mintPlannerToken(key, tokenOpts, request, now);
    token = minted.token;
    output = await fn(token, minted.installationId);
  } catch (err) {
    failure = err instanceof BrokerError ? err : new BrokerError(err?.message ?? 'Planner broker operation failed.');
  } finally {
    if (token) {
      try { await revokeToken(token, request); }
      catch { failure = new BrokerError('Planner token revocation failed; treat token as live until expiry.'); }
      token = undefined;
    }
  }
  if (failure) throw failure;
  return output;
}

/**
 * Reads Organization Project #1 via scoped Planner App installation token (with bounded pagination check) and revokes token in finally.
 */
export async function readProject1ViaPlannerApp(
  key,
  {
    appId = plannerBrokerConfig.appId,
    appSlug = plannerBrokerConfig.appSlug,
    org = plannerBrokerConfig.org,
    ownerType = 'org',
    projectNumber = plannerBrokerConfig.projectNumber
  } = {},
  request = plannerGithubRequest,
  now = Date.now()
) {
  return withRevokedPlannerToken(key, { appId, appSlug, org, ownerType, permissions: { organization_projects: 'read' } }, request, now, async token => {
    const allNodes = [];
    let after = null;
    let project = null;
    const isUser = ownerType === 'user';
    for (let page = 0; page < 4; page++) {
      const res = await request('POST', '/graphql', token, {
        query: isUser ? userProjectReadQuery : project1ReadQuery,
        variables: isUser ? { owner: org, num: projectNumber, after } : { org, num: projectNumber, after }
      });
      const p = isUser ? res?.data?.user?.projectV2 : res?.data?.organization?.projectV2;
      if (!p?.id) deny(`Project #${projectNumber} not returned from GraphQL via Planner App.`);
      project = p;
      allNodes.push(...(p.items?.nodes ?? []));
      if (!p.items?.pageInfo?.hasNextPage) break;
      if (page === 3) deny(`Project #${projectNumber} pagination exceeded 4-page safety bound.`);
      after = p.items.pageInfo.endCursor;
    }
    project.items = { ...project.items, nodes: allNodes };
    return { project, tokenRevoked: true, authSource: 'planner_app_broker' };
  });
}

/**
 * Updates pinned Project single-select fields via scoped Planner App write token and revokes immediately.
 */
export async function updateProject1FieldsViaPlannerApp(
  key,
  {
    appId = plannerBrokerConfig.appId,
    appSlug = plannerBrokerConfig.appSlug,
    org = plannerBrokerConfig.org,
    ownerType = 'org',
    projectId,
    itemId,
    updates
  },
  request = plannerGithubRequest,
  now = Date.now()
) {
  if (!projectId || !itemId || !Array.isArray(updates) || updates.length === 0)
    deny('Valid projectId, itemId, and non-empty updates are required.');
  return withRevokedPlannerToken(key, { appId, appSlug, org, ownerType, permissions: { organization_projects: 'write' } }, request, now, async token => {
    let updatedCount = 0;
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
    return { updatedCount, tokenRevoked: true, authSource: 'planner_app_broker' };
  });
}

/**
 * Posts one idempotent Planner routing/clarification comment on a pinned repository issue via Planner App (`issues: write`).
 * Checks existing issue comments first so repeated polls/restarts never post duplicates.
 */
export async function postPlannerCommentViaApp(
  key,
  {
    appId = plannerBrokerConfig.appId,
    appSlug = plannerBrokerConfig.appSlug,
    org = plannerBrokerConfig.org,
    ownerType = 'org',
    repo = plannerBrokerConfig.repo,
    repoId = plannerBrokerConfig.repoId,
    issueNumber,
    idempotencyKey,
    body
  },
  request = plannerGithubRequest,
  now = Date.now()
) {
  if (!/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(String(repo))) deny('Valid owner/repo required.');
  if (!Number.isSafeInteger(issueNumber) || issueNumber <= 0) deny('Valid issueNumber required.');
  if (typeof idempotencyKey !== 'string' || !/^[A-Za-z0-9:._-]{4,80}$/.test(idempotencyKey))
    deny('Valid alphanumeric idempotencyKey required.');
  if (typeof body !== 'string' || body.trim().length < 5 || body.length > 4000)
    deny('Comment body must be 5..4000 characters.');
  const marker = `<!-- pma-reconcile-idempotency:${idempotencyKey} -->`;
  const stampedBody = body.includes(marker) ? body : `${body.trim()}\n\n${marker}`;

  const effectiveRepoId = repo === plannerBrokerConfig.repo ? repoId : null;
  return withRevokedPlannerToken(key, { appId, appSlug, org, ownerType, repoId: effectiveRepoId, permissions: { issues: 'write' } }, request, now, async token => {
    const existing = await request('GET', `/repos/${repo}/issues/${issueNumber}/comments?per_page=100`, token);
    const dup = Array.isArray(existing) ? existing.find(c => typeof c?.body === 'string' && c.body.includes(marker)) : null;
    if (dup) {
      return { issueNumber, commentId: dup.id, replayed: true, tokenRevoked: true, authSource: 'planner_app_broker' };
    }
    const created = await request('POST', `/repos/${repo}/issues/${issueNumber}/comments`, token, { body: stampedBody });
    if (!Number.isSafeInteger(created?.id)) deny('Planner comment creation did not return comment ID.');
    return { issueNumber, commentId: created.id, replayed: false, tokenRevoked: true, authSource: 'planner_app_broker' };
  });
}
