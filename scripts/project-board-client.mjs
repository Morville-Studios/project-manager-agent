// GitHub Project #1 live GraphQL adapter + local durable SDLC Kanban store (#39, #48, #54, GOV-008).
// Works seamlessly with zero sudo: uses live `gh api graphql` when `project` scope is granted,
// or syncs real open GitHub issues (`gh issue list`) into a protected local `board-state.json` store.
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { project1Agents, project1Statuses, reconcileProjectItems } from './github-event-router.mjs';

export class ProjectBoardError extends Error {}
function fail(reason) { throw new ProjectBoardError(reason); }

const defaultOrg = 'Morville-Studios';
const defaultProjectNumber = 1;

function ensureDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}

function writeAtomicJson(filePath, data) {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, filePath);
}

/**
 * Checks whether `gh` has `project` / `read:project` scope to read Morville Studios Project #1.
 */
export function probeGitHubProject1({ org = defaultOrg, projectNumber = defaultProjectNumber, repoDir = process.cwd() } = {}) {
  try {
    const query = `query($org:String!, $num:Int!) {
      organization(login:$org) {
        projectV2(number:$num) {
          id title
          fields(first:20) {
            nodes {
              ... on ProjectV2SingleSelectField { id name options { id name } }
            }
          }
          items(first:50) {
            nodes {
              id
              fieldValues(first:12) {
                nodes {
                  ... on ProjectV2ItemFieldSingleSelectValue { name field { ... on ProjectV2FieldCommon { name } } }
                }
              }
              content {
                ... on Issue { number title url state }
              }
            }
          }
        }
      }
    }`;
    const raw = execFileSync('gh', ['api', 'graphql', '-f', `query=${query}`, '-F', `org=${org}`, '-F', `num=${projectNumber}`], {
      cwd: repoDir,
      encoding: 'utf8',
      timeout: 15_000,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const parsed = JSON.parse(raw);
    const proj = parsed?.data?.organization?.projectV2;
    if (!proj) return { live: false, reason: 'ProjectV2 not found or inaccessible.' };
    return { live: true, project: proj };
  } catch (error) {
    const msg = String(error?.stderr ?? error?.message ?? 'GraphQL query failed');
    return { live: false, reason: msg.includes('read:project') ? 'missing_read_project_scope' : msg.slice(0, 200) };
  }
}

export function fetchGitHubOpenIssues(limit = 30, repoDir = process.cwd()) {
  const raw = execFileSync('gh', ['issue', 'list', '--state', 'open', '--limit', String(limit), '--json', 'number,title,url,labels,updatedAt'], {
    cwd: repoDir,
    encoding: 'utf8',
    timeout: 15_000
  });
  return JSON.parse(raw);
}

function normalizeLiveProjectItems(proj) {
  const items = [];
  for (const node of proj?.items?.nodes ?? []) {
    if (!node?.content?.number) continue;
    const fields = {};
    for (const fv of node.fieldValues?.nodes ?? []) {
      const fName = fv?.field?.name;
      if (fName && fv?.name) fields[fName] = fv.name;
    }
    const status = project1Statuses.includes(fields.Status) ? fields.Status : 'Backlog';
    const assignedAgent = project1Agents.includes(fields['Assigned Agent']) ? fields['Assigned Agent'] : null;
    items.push({
      projectItemId: node.id,
      issueNumber: node.content.number,
      title: node.content.title,
      url: node.content.url,
      githubState: node.content.state,
      status,
      priority: fields.Priority ?? 'P1',
      size: fields.Size ?? 'M',
      assignedAgent,
      dependsOn: []
    });
  }
  return items;
}

/**
 * Loads or initializes the durable local Project #1 board cache synced with GitHub open issues
 * (or live GraphQL Project #1 when token scope permits).
 */
export function loadOrSyncBoard(stateDir, opts = {}) {
  ensureDir(stateDir);
  const boardFile = join(stateDir, 'board-state.json');
  const existing = existsSync(boardFile) ? JSON.parse(readFileSync(boardFile, 'utf8')) : { mode: 'local_synced_github', items: {} };
  const syncTtlMs = opts.syncTtlMs ?? 0;
  if (!opts.force && syncTtlMs > 0 && existing.updatedAt && (Date.now() - existing.updatedAt) < syncTtlMs && Object.keys(existing.items).length > 0) {
    return { ...existing, reconciled: reconcileProjectItems(Object.values(existing.items)), boardFile };
  }

  const probe = opts.skipGitHub ? { live: false, reason: 'offline' } : probeGitHubProject1(opts);
  let boardMode = 'local_synced_github';
  let githubProject = null;
  let syncNote = probe.live ? 'Connected live to GitHub Project #1' : `Synced from open GitHub issues (${probe.reason})`;

  if (probe.live) {
    boardMode = 'live_github_project_v2';
    githubProject = {
      id: probe.project.id,
      title: probe.project.title,
      fields: probe.project.fields?.nodes?.filter(f => f?.name) ?? []
    };
    const liveItems = normalizeLiveProjectItems(probe.project);
    for (const item of liveItems) {
      const prev = existing.items[String(item.issueNumber)] ?? {};
      existing.items[String(item.issueNumber)] = { ...prev, ...item };
    }
  } else if (!opts.skipGitHub) {
    try {
      const issues = (opts.issueFetcher ?? fetchGitHubOpenIssues)(30, opts.repoDir);
      for (const iss of issues) {
        const key = String(iss.number);
        const prev = existing.items[key];
        const priority = iss.labels?.some(l => /p0|critical/i.test(l.name)) ? 'P0' : (prev?.priority ?? 'P1');
        existing.items[key] = prev
          ? { ...prev, title: iss.title, url: iss.url, githubState: 'OPEN' }
          : {
              issueNumber: iss.number,
              title: iss.title,
              url: iss.url,
              githubState: 'OPEN',
              status: iss.number === 54 || iss.number === 56 ? 'Ready' : 'Backlog',
              priority,
              size: 'M',
              assignedAgent: 'architect',
              dependsOn: [],
              updatedAt: Date.now()
            };
      }
    } catch {
      syncNote = 'Using cached board (GitHub sync deferred)';
    }
  }

  const allItems = Object.values(existing.items);
  const reconciled = reconcileProjectItems(allItems);
  const state = {
    mode: boardMode,
    githubSyncNote: syncNote,
    githubProject,
    updatedAt: Date.now(),
    items: existing.items
  };
  writeAtomicJson(boardFile, state);
  return { ...state, reconciled, boardFile };
}

/**
 * Updates a ticket's Kanban status / assignment / execution metadata durably (and upstream in Project #1 if live).
 */
export function moveBoardItem(stateDir, issueNumber, patch = {}, opts = {}) {
  if (!Number.isSafeInteger(issueNumber) || issueNumber <= 0) fail('Valid issueNumber is required.');
  if (patch.status && !project1Statuses.includes(patch.status)) fail('Invalid Project #1 status: ' + patch.status);
  if (patch.assignedAgent !== undefined && patch.assignedAgent !== null && !project1Agents.includes(patch.assignedAgent))
    fail('Invalid assignedAgent: ' + patch.assignedAgent);
  if (patch.priority !== undefined && !['P0', 'P1', 'P2', 'P3'].includes(patch.priority))
    fail('Invalid priority: ' + patch.priority);
  if (patch.dependsOn !== undefined && (!Array.isArray(patch.dependsOn) || !patch.dependsOn.every(n => Number.isSafeInteger(n) && n > 0)))
    fail('Invalid dependsOn list.');

  ensureDir(stateDir);
  const boardFile = join(stateDir, 'board-state.json');
  const state = existsSync(boardFile)
    ? JSON.parse(readFileSync(boardFile, 'utf8'))
    : loadOrSyncBoard(stateDir, { skipGitHub: true, ...opts });

  const key = String(issueNumber);
  const prev = state.items[key] ?? {
    issueNumber,
    title: patch.title ?? `Issue #${issueNumber}`,
    status: 'Backlog',
    priority: 'P1',
    size: 'M',
    assignedAgent: null,
    dependsOn: []
  };
  const updated = {
    ...prev,
    ...patch,
    issueNumber,
    updatedAt: Date.now()
  };
  state.items[key] = updated;
  reconcileProjectItems(Object.values(state.items));

  // Optional live GraphQL ProjectV2 field updates (Status, Priority, Size, Assigned Agent)
  let upstreamSynced = false;
  if (state.mode === 'live_github_project_v2' && state.githubProject?.id && updated.projectItemId && !opts.skipGitHub) {
    const fieldMap = {
      Status: patch.status,
      Priority: patch.priority,
      Size: patch.size,
      'Assigned Agent': patch.assignedAgent
    };
    const mut = `mutation($p:ID!,$i:ID!,$f:ID!,$v:String!) {
      updateProjectV2ItemFieldValue(input:{projectId:$p,itemId:$i,fieldId:$f,value:{singleSelectOptionId:$v}}) {
        projectV2Item { id }
      }
    }`;
    for (const [fieldName, val] of Object.entries(fieldMap)) {
      if (!val) continue;
      const field = state.githubProject.fields?.find(f => f.name === fieldName);
      const opt = field?.options?.find(o => o.name === val);
      if (field?.id && opt?.id) {
        execFileSync('gh', [
          'api', 'graphql',
          '-f', `query=${mut}`,
          '-F', `p=${state.githubProject.id}`,
          '-F', `i=${updated.projectItemId}`,
          '-F', `f=${field.id}`,
          '-F', `v=${opt.id}`
        ], { encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'] });
        upstreamSynced = true;
      }
    }
  }

  state.updatedAt = Date.now();
  writeAtomicJson(boardFile, state);
  return { item: updated, upstreamSynced, boardFile };
}
