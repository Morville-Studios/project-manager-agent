import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readProject1ViaPlannerApp } from '../scripts/planner-broker.mjs';
import { createPmDashboardServer } from '../scripts/pm-dashboard.mjs';
import {
  listProjectConnections,
  parseGitHubProjectInput,
  upsertProjectConnection
} from '../scripts/project-connection.mjs';
import { createTemporalActivities } from '../scripts/temporal-activities.mjs';

test('parseGitHubProjectInput validates Org and User Project V2 URLs and local git repository ownership', () => {
  const orgParsed = parseGitHubProjectInput({
    projectUrl: 'https://github.com/orgs/Acme-AI/projects/7/views/2',
    repo: 'Acme-AI/platform-api',
    localRepoDir: process.cwd(),
    pollIntervalSeconds: 25
  });
  assert.equal(orgParsed.ownerType, 'org');
  assert.equal(orgParsed.owner, 'Acme-AI');
  assert.equal(orgParsed.projectNumber, 7);
  assert.equal(orgParsed.repo, 'Acme-AI/platform-api');
  assert.equal(orgParsed.connectionId, 'conn-org-acme-ai-7');
  assert.equal(orgParsed.temporalWorkflowId, 'pma-project-conn-org-acme-ai-7');
  assert.equal(orgParsed.pollIntervalMs, 25_000);

  const userParsed = parseGitHubProjectInput({
    projectUrl: 'https://github.com/users/adonisv79/projects/4',
    repo: 'adonisv79/demo-repo',
    localRepoDir: process.cwd()
  });
  assert.equal(userParsed.ownerType, 'user');
  assert.equal(userParsed.owner, 'adonisv79');
  assert.equal(userParsed.projectNumber, 4);
  assert.equal(userParsed.temporalWorkflowId, 'pma-project-conn-user-adonisv79-4');

  assert.throws(() => parseGitHubProjectInput({
    projectUrl: 'https://evil.example/orgs/Acme/projects/1',
    repo: 'Acme/app'
  }), /Invalid GitHub Project URL/);

  const nonGitDir = mkdtempSync(join(tmpdir(), 'pma-nongit-'));
  try {
    assert.throws(() => parseGitHubProjectInput({
      projectUrl: 'https://github.com/orgs/Acme/projects/1',
      repo: 'Acme/app',
      localRepoDir: nonGitDir
    }), /not a git repository/);
  } finally {
    rmSync(nonGitDir, { recursive: true, force: true });
  }
});

test('planner-broker supports dynamic Org and User GitHub Projects with strict token revocation', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  let revokedCount = 0;

  const mockReq = async (method, path, _cred, body) => {
    if (path === '/app') return { id: 7001, slug: 'custom-planner', owner: { login: 'adonisv79', type: 'User' } };
    if (path === '/users/adonisv79/installation') return { id: 888, app_id: 7001, suspended_at: null };
    if (path === '/app/installations/888/access_tokens') return { token: 'ghs_userProjToken_123456', permissions: body.permissions };
    if (method === 'DELETE' && path === '/installation/token') {
      revokedCount += 1;
      return null;
    }
    if (path === '/graphql') {
      assert.match(body.query, /user\(login:\$owner\)/);
      assert.equal(body.variables.owner, 'adonisv79');
      assert.equal(body.variables.num, 4);
      return {
        data: {
          user: {
            projectV2: {
              id: 'PVT_USER_4',
              title: 'Personal Project 4',
              fields: { nodes: [] },
              items: { pageInfo: { hasNextPage: false }, nodes: [] }
            }
          }
        }
      };
    }
    throw new Error('Unexpected path: ' + path);
  };

  const res = await readProject1ViaPlannerApp(pem, {
    appId: 7001,
    appSlug: 'custom-planner',
    org: 'adonisv79',
    ownerType: 'user',
    projectNumber: 4
  }, mockReq);
  assert.equal(res.project.id, 'PVT_USER_4');
  assert.equal(revokedCount, 1);
});

test('Command Center configures, probes, switches, and syncs multiple GitHub Project connections & Temporal sync activity', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pma-conn-dash-'));
  chmodSync(dir, 0o700);

  const ollama = createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/api/tags') return void res.end(JSON.stringify({ models: [{ name: 'qwen3.8:27b-32k' }] }));
      if (req.url === '/api/show') return void res.end(JSON.stringify({ parameters: 'num_ctx 32768', model_info: { 'qwen.context_length': 32768 } }));
      if (req.url === '/api/ps') return void res.end(JSON.stringify({ models: [{ name: 'qwen3.8:27b-32k', context_length: 32768 }] }));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const sys = body.messages?.[0]?.content ?? '';
      const out = sys.includes('local_architect')
        ? { summary: 'Acme task', tasks: [{ taskId: 'acme-1', title: 'Add doc', targetFile: 'docs/examples/acme.md', instruction: 'Add acme.md' }] }
        : (sys.includes('developer')
          ? { summary: 'Done', commitMessage: 'docs: acme', edits: [{ filePath: 'docs/examples/acme.md', content: '# Acme\n' }] }
          : { verdict: 'PASS', findings: 'Clean', securityEscalation: false });
      res.end(JSON.stringify({ done: true, model: 'qwen3.8:27b-32k', message: { content: JSON.stringify(out) } }));
    });
  });
  await new Promise(r => ollama.listen(0, '127.0.0.1', r));

  const issuesByRepo = {
    'Morville-Studios/project-manager-agent': [{ number: 10, title: 'Morville Issue 10', url: 'https://example.test/m/10', labels: [] }],
    'Acme-AI/demo-service': [
      { number: 201, title: 'Acme Feature 201', url: 'https://example.test/a/201', labels: [{ name: 'P0' }] },
      { number: 202, title: 'Acme Feature 202', url: 'https://example.test/a/202', labels: [] }
    ]
  };

  const srv = createPmDashboardServer({
    repoDir: process.cwd(),
    stateDir: dir,
    ollamaUrl: `http://127.0.0.1:${ollama.address().port}`,
    temporalHttpUrl: 'http://127.0.0.1:1',
    model: 'qwen3.8:27b-32k',
    targetPrefix: 'docs/examples/',
    allowTemporaryGhCli: false,
    issueFetcher: (_limit, _cwd, repo) => issuesByRepo[repo] ?? [],
    testRunner: () => ({ passed: true, exitCode: 0, summary: 'ok', outputTail: '' })
  });
  const addr = await srv.listen(0);
  const baseUrl = `http://localhost:${addr.port}`;

  try {
    // 1. Default connection is Morville-Studios Project #1
    const initConns = await (await fetch(baseUrl + '/api/connections')).json();
    assert.equal(initConns.activeConnection.owner, 'Morville-Studios');
    assert.equal(initConns.activeConnection.projectNumber, 1);

    // 2. Connect a second GitHub Project (Acme-AI Project #7)
    const connectRes = await fetch(baseUrl + '/api/connections/connect', {
      method: 'POST',
      headers: { Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        projectUrl: 'https://github.com/orgs/Acme-AI/projects/7',
        repo: 'Acme-AI/demo-service',
        localRepoDir: process.cwd(),
        pollIntervalSeconds: 30,
        autoDispatchReady: false
      })
    });
    assert.equal(connectRes.status, 200);
    const connected = await connectRes.json();
    assert.equal(connected.connection.owner, 'Acme-AI');
    assert.equal(connected.connection.projectNumber, 7);
    assert.equal(connected.boardSummary.itemCount, 2);

    // 3. Board now reflects Acme-AI issues (#201, #202), isolated from Morville (#10)
    const acmeBoard = await (await fetch(baseUrl + '/api/board')).json();
    assert.ok(acmeBoard.items['201']);
    assert.ok(acmeBoard.items['202']);
    assert.equal(acmeBoard.items['10'], undefined);

    // 4. Temporal syncProjectConnectionActivity updates durable sync receipt in project-connections.sqlite
    const activities = createTemporalActivities({
      stateDir: dir,
      allowTemporaryGhCli: false,
      issueFetcher: (_limit, _cwd, repo) => issuesByRepo[repo] ?? []
    });
    const syncReceipt = await activities.syncProjectConnectionActivity({
      connection: connected.connection,
      rootStateDir: dir
    });
    assert.equal(syncReceipt.totalItems, 2);
    const savedRows = listProjectConnections(join(dir, 'project-connections.sqlite'));
    const acmeRow = savedRows.find(c => c.connectionId === 'conn-org-acme-ai-7');
    assert.equal(acmeRow.lastItemCount, 2);
    assert.ok(acmeRow.lastSyncedAt > 0);

    // 5. Run orchestration on #201 under Acme-AI connection -> SEC-002 grant binds to repo 'Acme-AI/demo-service'
    await fetch(baseUrl + '/api/runs/start', {
      method: 'POST',
      headers: { Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ issueNumber: 201, objective: 'Create docs/examples/acme.md' })
    });
    let acmeRun = null;
    for (let i = 0; i < 40; i++) {
      const rData = await (await fetch(baseUrl + '/api/runs')).json();
      acmeRun = rData.runs[0];
      if (acmeRun && acmeRun.state !== 'running') break;
      await new Promise(r => setTimeout(r, 50));
    }
    assert.equal(acmeRun?.state, 'ready_for_chief_review');
    assert.equal(acmeRun.result.sec002Grant.action.repo, 'Acme-AI/demo-service');

    // 6. Switch back to Morville-Studios connection
    const switchRes = await fetch(baseUrl + '/api/connections/activate', {
      method: 'POST',
      headers: { Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ connectionId: initConns.activeConnection.connectionId })
    });
    assert.equal(switchRes.status, 200);
    const morvilleBoard = await (await fetch(baseUrl + '/api/board?force=1')).json();
    assert.ok(morvilleBoard.items['10']);
    assert.equal(morvilleBoard.items['201'], undefined);
  } finally {
    await srv.close();
    await new Promise(r => ollama.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  }
});
