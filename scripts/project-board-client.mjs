// GitHub Project #1 live GraphQL adapter + local durable SDLC Kanban store (#39, #48, #54, GOV-008).
// Works seamlessly with zero sudo: uses live `gh api graphql` when `project` scope is granted,
// or syncs real open GitHub issues (`gh issue list`) into a protected local `board-state.json` store.
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDispatchableDevelopmentIssue, project1Agents, project1Statuses, reconcileProjectItems } from './github-event-router.mjs';
import { project1ReadQuery, project1UpdateMutation, postPlannerCommentViaApp, readProject1ViaPlannerApp, updateProject1FieldsViaPlannerApp, userProjectReadQuery } from './planner-broker.mjs';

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
export function probeGitHubProject1({
  org = defaultOrg,
  owner,
  ownerType = 'org',
  projectNumber = defaultProjectNumber,
  repoDir = process.cwd(),
  allowTemporaryGhCli = true
} = {}) {
  if (!allowTemporaryGhCli) return { live: false, reason: 'temporary_cli_disabled' };
  const targetOwner = owner ?? org ?? defaultOrg;
  const isUser = ownerType === 'user';
  try {
    const ghArgs = isUser
      ? ['api', 'graphql', '-f', `query=${userProjectReadQuery}`, '-F', `owner=${targetOwner}`, '-F', `num=${projectNumber}`]
      : ['api', 'graphql', '-f', `query=${project1ReadQuery}`, '-F', `org=${targetOwner}`, '-F', `num=${projectNumber}`];
    const raw = execFileSync('gh', ghArgs, {
      cwd: repoDir,
      encoding: 'utf8',
      timeout: 15_000,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const parsed = JSON.parse(raw);
    const proj = isUser ? parsed?.data?.user?.projectV2 : parsed?.data?.organization?.projectV2;
    if (!proj) return { live: false, reason: `ProjectV2 (${ownerType}:${targetOwner}#${projectNumber}) not found or inaccessible.` };
    return { live: true, project: proj, authSource: 'temporary_owner_cli' };
  } catch (error) {
    const msg = String(error?.stderr ?? error?.message ?? 'GraphQL query failed');
    return { live: false, reason: msg.includes('read:project') ? 'missing_read_project_scope' : msg.slice(0, 200) };
  }
}

export function fetchGitHubOpenIssues(limit = 30, repoDir = process.cwd(), repo = null) {
  const args = ['issue', 'list', '--state', 'open', '--limit', String(limit), '--json', 'number,title,url,labels,updatedAt'];
  if (repo && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    args.push('--repo', repo);
  }
  const raw = execFileSync('gh', args, {
    cwd: repoDir,
    encoding: 'utf8',
    timeout: 15_000
  });
  return JSON.parse(raw);
}

function normalizeLiveProjectItems(proj) {
  const items = [];
  const prItems = [];
  for (const node of proj?.items?.nodes ?? []) {
    if (!node?.content?.number) continue;
    const fields = {};
    for (const fv of node.fieldValues?.nodes ?? []) {
      const fName = fv?.field?.name;
      if (fName && fv?.name) fields[fName] = fv.name;
    }
    const status = project1Statuses.includes(fields.Status) ? fields.Status : 'Backlog';
    const assignedAgent = project1Agents.includes(fields['Assigned Agent']) ? fields['Assigned Agent'] : null;
    const isPr = node.content.__typename === 'PullRequest' || typeof node.content.merged === 'boolean' || /\/pull\/\d+$/.test(String(node.content.url ?? ''));
    const normalized = {
      projectItemId: node.id,
      itemKind: isPr ? 'pull_request' : 'issue',
      issueNumber: node.content.number,
      title: node.content.title,
      url: node.content.url,
      githubState: node.content.state,
      merged: isPr ? Boolean(node.content.merged) : undefined,
      mergedAt: isPr ? (node.content.mergedAt ?? null) : undefined,
      status,
      priority: fields.Priority ?? 'P1',
      size: fields.Size ?? 'M',
      assignedAgent,
      dependsOn: []
    };
    if (isPr) prItems.push(normalized);
    else items.push(normalized);
  }
  return { items, prItems };
}

/**
 * Loads or initializes the durable local Project #1 board cache synced with GitHub open issues
 * (or live GraphQL Project #1 when token scope permits).
 */
function applySyncIntoBoardState(stateDir, boardFile, existing, opts, probe) {
  const targetOwner = opts.owner ?? opts.org ?? existing.projectConfig?.owner ?? defaultOrg;
  const targetOwnerType = opts.ownerType ?? existing.projectConfig?.ownerType ?? 'org';
  const targetProjNum = opts.projectNumber ?? existing.projectConfig?.projectNumber ?? defaultProjectNumber;
  const targetRepo = opts.repo ?? existing.projectConfig?.repo ?? 'Morville-Studios/project-manager-agent';
  const projLabel = `${targetOwnerType === 'user' ? 'users' : 'orgs'}/${targetOwner}/projects/${targetProjNum}`;

  let boardMode = 'local_synced_github';
  let githubProject = null;
  let authSource = probe.authSource ?? 'local_cache';
  let syncNote = probe.live
    ? `Connected to GitHub Project (${projLabel}) via ${authSource}`
    : `Synced from open GitHub issues on ${targetRepo} (${probe.reason})`;

  const existingPrItems = existing.prItems ?? {};
  if (probe.live) {
    boardMode = authSource === 'planner_app_broker' ? 'planner_app_project_v2' : 'live_github_project_v2';
    githubProject = {
      id: probe.project.id,
      title: probe.project.title,
      fields: probe.project.fields?.nodes?.filter(f => f?.name) ?? []
    };
    const { items: liveItems, prItems: livePrItems } = normalizeLiveProjectItems(probe.project);
    for (const item of liveItems) {
      const prev = existing.items[String(item.issueNumber)] ?? {};
      existing.items[String(item.issueNumber)] = { ...prev, ...item };
    }
    for (const pr of livePrItems) {
      const prev = existingPrItems[String(pr.issueNumber)] ?? {};
      existingPrItems[String(pr.issueNumber)] = { ...prev, ...pr };
    }
  } else if (!opts.skipGitHub) {
    try {
      const issues = (opts.issueFetcher ?? fetchGitHubOpenIssues)(30, opts.repoDir, targetRepo);
      for (const iss of issues) {
        const key = String(iss.number);
        const prev = existing.items[key];
        const priority = iss.labels?.some(l => /p0|critical/i.test(l.name)) ? 'P0' : (prev?.priority ?? 'P1');
        // Never auto-place umbrella #54 or subordinate #56 in Ready as an executable task (#54 requirement 6).
        const defaultStatus = isDispatchableDevelopmentIssue(iss.number) ? 'Backlog' : 'In Progress';
        existing.items[key] = prev
          ? {
              ...prev,
              title: iss.title,
              url: iss.url,
              githubState: 'OPEN',
              umbrellaProtected: !isDispatchableDevelopmentIssue(iss.number),
              status: !isDispatchableDevelopmentIssue(iss.number) && prev.status === 'Ready' ? 'In Progress' : prev.status
            }
          : {
              issueNumber: iss.number,
              title: iss.title,
              url: iss.url,
              githubState: 'OPEN',
              umbrellaProtected: !isDispatchableDevelopmentIssue(iss.number),
              status: defaultStatus,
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
    authSource,
    githubSyncNote: syncNote,
    projectConfig: {
      ownerType: targetOwnerType,
      owner: targetOwner,
      projectNumber: targetProjNum,
      repo: targetRepo
    },
    githubProject,
    updatedAt: Date.now(),
    items: existing.items,
    prItems: existingPrItems
  };
  writeAtomicJson(boardFile, state);
  return { ...state, reconciled, boardFile };
}

export function loadOrSyncBoard(stateDir, opts = {}) {
  ensureDir(stateDir);
  const boardFile = join(stateDir, 'board-state.json');
  const existing = existsSync(boardFile) ? JSON.parse(readFileSync(boardFile, 'utf8')) : { mode: 'local_synced_github', items: {} };
  const syncTtlMs = opts.syncTtlMs ?? 0;
  if (!opts.force && syncTtlMs > 0 && existing.updatedAt && (Date.now() - existing.updatedAt) < syncTtlMs && Object.keys(existing.items).length > 0) {
    return { ...existing, reconciled: reconcileProjectItems(Object.values(existing.items)), boardFile };
  }
  const probe = opts.skipGitHub ? { live: false, reason: 'offline' } : probeGitHubProject1(opts);
  return applySyncIntoBoardState(stateDir, boardFile, existing, opts, probe);
}

/**
 * Async board sync preferring scoped Planner App credentials (`morville-agent-planner`),
 * with optional temporary owner CLI fallback strictly for manual verification.
 */
export async function loadOrSyncBoardAsync(stateDir, opts = {}) {
  ensureDir(stateDir);
  const boardFile = join(stateDir, 'board-state.json');
  const existing = existsSync(boardFile) ? JSON.parse(readFileSync(boardFile, 'utf8')) : { mode: 'local_synced_github', items: {} };
  const syncTtlMs = opts.syncTtlMs ?? 0;
  if (!opts.force && syncTtlMs > 0 && existing.updatedAt && (Date.now() - existing.updatedAt) < syncTtlMs && Object.keys(existing.items).length > 0) {
    return { ...existing, reconciled: reconcileProjectItems(Object.values(existing.items)), boardFile };
  }

  let probe = { live: false, reason: 'offline' };
  if (!opts.skipGitHub) {
    if (opts.plannerApp?.keyPem && opts.plannerApp?.appId) {
      try {
        const res = await readProject1ViaPlannerApp(opts.plannerApp.keyPem, {
          appId: opts.plannerApp.appId,
          appSlug: opts.plannerApp.appSlug,
          org: opts.owner ?? opts.org ?? defaultOrg,
          ownerType: opts.ownerType ?? 'org',
          projectNumber: opts.projectNumber ?? defaultProjectNumber
        }, opts.plannerApp.request);
        probe = { live: true, project: res.project, authSource: res.authSource };
      } catch (err) {
        probe = { live: false, reason: err?.message ?? 'planner_app_error' };
      }
    } else {
      probe = probeGitHubProject1(opts);
    }
  }
  return applySyncIntoBoardState(stateDir, boardFile, existing, opts, probe);
}

/**
 * Updates a ticket's Kanban status / assignment / execution metadata durably (and upstream in Project #1 if live).
 */
function prepareBoardUpdate(stateDir, issueNumber, patch = {}, opts = {}) {
  if (!Number.isSafeInteger(issueNumber) || issueNumber <= 0) fail('Valid issueNumber is required.');
  if (patch.status && !project1Statuses.includes(patch.status)) fail('Invalid Project #1 status: ' + patch.status);
  if (patch.assignedAgent !== undefined && patch.assignedAgent !== null && !project1Agents.includes(patch.assignedAgent))
    fail('Invalid assignedAgent: ' + patch.assignedAgent);
  if (patch.priority !== undefined && !['P0', 'P1', 'P2', 'P3'].includes(patch.priority))
    fail('Invalid priority: ' + patch.priority);
  if (patch.dependsOn !== undefined && (!Array.isArray(patch.dependsOn) || !patch.dependsOn.every(n => Number.isSafeInteger(n) && n > 0)))
    fail('Invalid dependsOn list.');
  if (patch.status === 'Ready' && !isDispatchableDevelopmentIssue(issueNumber) && !opts.allowUmbrellaReady) {
    fail(`Umbrella/subordinate milestone issue #${issueNumber} cannot be queued into Ready for duplicate coding execution.`);
  }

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
  const prevStatus = prev.status;
  const rejectedReturn = (prevStatus === 'QA & Security Review' || prevStatus === 'Awaiting Merging') &&
    (patch.status === 'Ready' || patch.status === 'In Progress');
  const nextDispatchEpoch = patch.dispatchEpoch ?? (
    patch.status === 'Ready' && prevStatus !== 'Ready' ? Date.now() : prev.dispatchEpoch
  );
  const nextAssignedAgent = patch.assignedAgent !== undefined
    ? patch.assignedAgent
    : (rejectedReturn ? 'developer' : prev.assignedAgent);

  const updated = {
    ...prev,
    ...patch,
    assignedAgent: nextAssignedAgent,
    ...(nextDispatchEpoch !== undefined ? { dispatchEpoch: nextDispatchEpoch } : {}),
    ...(rejectedReturn ? { rejectionCount: (prev.rejectionCount ?? 0) + 1 } : {}),
    issueNumber,
    updatedAt: Date.now()
  };
  state.items[key] = updated;
  reconcileProjectItems(Object.values(state.items));

  const fieldMap = { Status: patch.status, Priority: patch.priority, Size: patch.size, 'Assigned Agent': patch.assignedAgent };
  const resolvedUpdates = [];
  if (state.githubProject?.id && updated.projectItemId) {
    for (const [fieldName, val] of Object.entries(fieldMap)) {
      if (!val) continue;
      const field = state.githubProject.fields?.find(f => f.name === fieldName);
      const opt = field?.options?.find(o => o.name === val);
      if (field?.id && opt?.id) resolvedUpdates.push({ fieldId: field.id, optionId: opt.id });
    }
  }
  return { boardFile, state, updated, resolvedUpdates };
}

export function moveBoardItem(stateDir, issueNumber, patch = {}, opts = {}) {
  const { boardFile, state, updated, resolvedUpdates } = prepareBoardUpdate(stateDir, issueNumber, patch, opts);
  let upstreamSynced = false;
  if (state.mode === 'live_github_project_v2' && resolvedUpdates.length > 0 && !opts.skipGitHub && opts.allowTemporaryGhCli !== false) {
    for (const u of resolvedUpdates) {
      execFileSync('gh', [
        'api', 'graphql',
        '-f', `query=${project1UpdateMutation}`,
        '-F', `p=${state.githubProject.id}`,
        '-F', `i=${updated.projectItemId}`,
        '-F', `f=${u.fieldId}`,
        '-F', `v=${u.optionId}`
      ], { encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'] });
      upstreamSynced = true;
    }
  }
  state.updatedAt = Date.now();
  writeAtomicJson(boardFile, state);
  return { item: updated, upstreamSynced, boardFile };
}

/**
 * Async Project #1 mutation prioritizing scoped Planner App broker (`planner_app_broker`),
 * falling back to temporary owner CLI only when explicitly allowed for interactive verification.
 */
export async function moveBoardItemAsync(stateDir, issueNumber, patch = {}, opts = {}) {
  const { boardFile, state, updated, resolvedUpdates } = prepareBoardUpdate(stateDir, issueNumber, patch, opts);
  let upstreamSynced = false;
  let syncAuthSource = null;

  if (!opts.skipGitHub && resolvedUpdates.length > 0) {
    if (opts.plannerApp?.keyPem && opts.plannerApp?.appId && state.githubProject?.id && updated.projectItemId) {
      await updateProject1FieldsViaPlannerApp(opts.plannerApp.keyPem, {
        appId: opts.plannerApp.appId,
        appSlug: opts.plannerApp.appSlug,
        org: opts.owner ?? opts.org ?? state.projectConfig?.owner ?? defaultOrg,
        ownerType: opts.ownerType ?? state.projectConfig?.ownerType ?? 'org',
        projectId: state.githubProject.id,
        itemId: updated.projectItemId,
        updates: resolvedUpdates
      }, opts.plannerApp.request);
      upstreamSynced = true;
      syncAuthSource = 'planner_app_broker';
    } else if (state.mode === 'live_github_project_v2' && opts.allowTemporaryGhCli === true) {
      for (const u of resolvedUpdates) {
        execFileSync('gh', [
          'api', 'graphql',
          '-f', `query=${project1UpdateMutation}`,
          '-F', `p=${state.githubProject.id}`,
          '-F', `i=${updated.projectItemId}`,
          '-F', `f=${u.fieldId}`,
          '-F', `v=${u.optionId}`
        ], { encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'] });
      }
      upstreamSynced = true;
      syncAuthSource = 'temporary_owner_cli';
    }
  }

  state.updatedAt = Date.now();
  writeAtomicJson(boardFile, state);
  return { item: updated, upstreamSynced, syncAuthSource, boardFile };
}

/**
 * Synchronizes verified SDLC execution results back to Project #1 status, fields, and optional issue summary.
 */
export async function syncExecutionResultToBoard(stateDir, result, opts = {}) {
  const status = result.status === 'ready_for_chief_review'
    ? 'Awaiting Merging'
    : (result.status === 'escalated' ? 'BLOCKED' : 'In Progress');
  const assignedAgent = status === 'Awaiting Merging' ? 'owner' : 'architect';
  const moved = await moveBoardItemAsync(stateDir, result.issueNumber, {
    status,
    assignedAgent,
    commitSha: result.commitSha,
    patchPath: result.patchPath,
    authId: result.sec002Grant?.authId ?? null,
    workflowId: result.temporalWorkflow?.workflowId ?? null,
    testSummary: result.testSummary ?? ''
  }, opts);

  let commentPosted = false;
  if (typeof opts.commentPoster === 'function') {
    await opts.commentPoster({
      issueNumber: result.issueNumber,
      status,
      commitSha: result.commitSha,
      testSummary: result.testSummary,
      workflowId: result.temporalWorkflow?.workflowId ?? null,
      authId: result.sec002Grant?.authId ?? null
    });
    commentPosted = true;
  } else if (!opts.skipGitHub && opts.plannerApp?.keyPem && opts.plannerApp?.appId && result.issueNumber) {
    const idempotencyKey = `sync-${result.issueNumber}-${status}-${String(result.commitSha ?? 'none').slice(0, 12)}`;
    const body = `Automated board sync (#${result.issueNumber}): status **${status}**, assigned \`${assignedAgent}\`, tests: ${result.testSummary || 'n/a'}, SEC-002 grant: \`${result.sec002Grant?.authId ?? 'none'}\`.`;
    const postRes = await postPlannerCommentViaApp(opts.plannerApp.keyPem, {
      appId: opts.plannerApp.appId,
      appSlug: opts.plannerApp.appSlug,
      org: opts.owner ?? opts.org ?? moved.item?.owner ?? defaultOrg,
      ownerType: opts.ownerType ?? 'org',
      repo: opts.repo ?? 'Morville-Studios/project-manager-agent',
      issueNumber: result.issueNumber,
      idempotencyKey,
      body
    }, opts.plannerApp.request);
    commentPosted = !postRes.replayed;
  }
  return { ...moved, commentPosted };
}
