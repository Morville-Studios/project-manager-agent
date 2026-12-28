import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { generateKeyPairSync, sign } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPmDashboardServer } from '../scripts/pm-dashboard.mjs';
import { approveAuthorization, enrollOwnerCredential, getAuthorization } from '../scripts/sec002-auth-core.mjs';

test('SDLC Command Center serves 8-column Kanban board, executes live mock pipeline, moves cards, and delivers via SEC-002', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pma-dash-'));
  chmodSync(dir, 0o700);
  const authDb = join(dir, 'sec002-auth.sqlite');

  const ollama = createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/api/tags') return void res.end(JSON.stringify({ models: [{ name: 'qwen3.8:27b-32k' }] }));
      if (req.url === '/api/show') return void res.end(JSON.stringify({ parameters: 'num_ctx 32768', model_info: { 'qwen.context_length': 32768 } }));
      if (req.url === '/api/ps') return void res.end(JSON.stringify({ models: [{ name: 'qwen3.8:27b-32k', context_length: 32768 }] }));
      if (req.url === '/api/chat') {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const sys = body.messages?.[0]?.content ?? '';
        let payload;
        if (sys.includes('local_architect')) {
          payload = { tasks: [{ taskId: 'dash-t1', title: 'Add demo file', targetFile: 'docs/examples/dash-demo.md', instruction: 'Create docs/examples/dash-demo.md.' }] };
        } else if (sys.includes('developer')) {
          payload = {
            commitMessage: 'docs: dash demo',
            summary: 'Added dash-demo.md',
            edits: [{ filePath: 'docs/examples/dash-demo.md', content: '# Demo\nGenerated via Command Center.\n' }]
          };
        } else {
          payload = { verdict: 'PASS', findings: 'Verified.', securityEscalation: false };
        }
        res.end(JSON.stringify({ done: true, done_reason: 'stop', model: 'qwen3.8:27b-32k', message: { content: JSON.stringify(payload) } }));
        return;
      }
      res.writeHead(404).end();
    });
  });
  await new Promise(r => ollama.listen(0, '127.0.0.1', r));

  const srv = createPmDashboardServer({
    repoDir: process.cwd(),
    stateDir: dir,
    dbPath: authDb,
    ollamaUrl: `http://127.0.0.1:${ollama.address().port}`,
    temporalHttpUrl: 'http://127.0.0.1:1',
    model: 'qwen3.8:27b-32k',
    targetPrefix: 'docs/examples/',
    skipGitHub: true,
    issueFetcher: () => [
      { number: 54, title: 'Umbrella SDLC', url: 'https://example.test/54', labels: [{ name: 'P0' }] },
      { number: 70, title: 'Normal SDLC Task', url: 'https://example.test/70', labels: [{ name: 'P1' }] }
    ],
    testRunner: () => ({ passed: true, exitCode: 0, summary: '52 passed', outputTail: '' })
  });
  const addr = await srv.listen(0);
  const baseUrl = `http://localhost:${addr.port}`;

  try {
    // 1. UI HTML
    const uiRes = await fetch(baseUrl + '/');
    assert.equal(uiRes.status, 200);
    assert.ok((await uiRes.text()).includes('AI-BOX SDLC Command Center'));

    // 2. Reject queuing #54 into Ready; allow normal task #70 into Ready
    const blockedUmbrellaMove = await fetch(baseUrl + '/api/board/move', {
      method: 'POST',
      headers: { Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ issueNumber: 54, status: 'Ready' })
    });
    assert.equal(blockedUmbrellaMove.status, 400);

    const moveRes = await fetch(baseUrl + '/api/board/move', {
      method: 'POST',
      headers: { Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ issueNumber: 70, status: 'Ready', priority: 'P0', assignedAgent: 'architect' })
    });
    assert.equal(moveRes.status, 200);
    const moved = await moveRes.json();
    assert.equal(moved.item.status, 'Ready');
    assert.equal(moved.item.priority, 'P0');

    // Verify batch endpoint executes Ready queue using supplied ticketSnapshot
    const batchRes = await fetch(baseUrl + '/api/runs/batch', {
      method: 'POST',
      headers: { Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ticketsByIssue: {
          70: { issue: { number: 70, title: 'Batch 70', body: 'Create docs/examples/dash-demo.md cleanly.' }, comments: [] }
        }
      })
    });
    assert.equal(batchRes.status, 202);
    let batchRun = null;
    for (let i = 0; i < 40; i++) {
      const rData = await (await fetch(baseUrl + '/api/runs')).json();
      batchRun = rData.runs[0];
      if (batchRun && batchRun.state !== 'running') break;
      await new Promise(r => setTimeout(r, 50));
    }
    assert.equal(batchRun?.state, 'ready_for_chief_review');

    // Verify creating a planned SDLC ticket, reconciliation endpoint, review store, and containment status
    const createRes = await fetch(baseUrl + '/api/board/create', {
      method: 'POST',
      headers: { Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Planned Local Ticket', objective: 'Add dash-demo.md', priority: 'P0', status: 'Backlog' })
    });
    assert.equal(createRes.status, 201);
    const createdTicket = await createRes.json();
    assert.ok(createdTicket.item.issueNumber >= 1000);

    const reconcileRes = await fetch(baseUrl + '/api/reconcile/apply-local', {
      method: 'POST',
      headers: { Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    assert.equal(reconcileRes.status, 200);

    // 3. Trigger async SDLC pipeline run on issue #55 and wait for ready_for_chief_review
    const startRes = await fetch(baseUrl + '/api/runs/start', {
      method: 'POST',
      headers: { Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ issueNumber: 55, objective: 'Create docs/examples/dash-demo.md cleanly.' })
    });
    assert.equal(startRes.status, 202);

    let run = null;
    for (let i = 0; i < 40; i++) {
      const rData = await (await fetch(baseUrl + '/api/runs')).json();
      run = rData.runs[0];
      if (run && run.state !== 'running') break;
      await new Promise(r => setTimeout(r, 100));
    }
    assert.equal(run?.state, 'ready_for_chief_review');
    assert.ok(run.patchPreview?.includes('Generated via Command Center.'));

    // Card auto-moved to Awaiting Merging!
    const boardAfter = await (await fetch(baseUrl + '/api/board')).json();
    assert.equal(boardAfter.items['55'].status, 'Awaiting Merging');

    // Also verify unapproved grant is rejected (passkey authorization enforcement)
    const unapprovedDeliver = await fetch(baseUrl + '/api/runs/deliver', {
      method: 'POST',
      headers: { Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ authId: run.result.sec002Grant.authId })
    });
    assert.equal(unapprovedDeliver.status, 400);

    // 4. Approve SEC-002 grant and deliver via UI API -> moves card to Done!
    const authId = run.result.sec002Grant.authId;
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    enrollOwnerCredential(authDb, { credentialId: 'dash-key', publicKeySpki: publicKey.export({ format: 'pem', type: 'spki' }) });
    const g = getAuthorization(authDb, authId);
    const sd = Buffer.from('dash-' + g.challenge);
    approveAuthorization(authDb, {
      authId,
      credentialId: 'dash-key',
      clientDataChallenge: g.challenge,
      userVerified: true,
      signCount: 1,
      signedData: sd,
      signatureBase64Url: sign(null, sd, privateKey).toString('base64url'),
      expectedRpId: 'localhost',
      actualRpId: 'localhost',
      expectedOrigin: baseUrl,
      actualOrigin: baseUrl
    });

    const delRes = await fetch(baseUrl + '/api/runs/deliver', {
      method: 'POST',
      headers: { Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ authId })
    });
    assert.equal(delRes.status, 200);
    assert.equal((await delRes.json()).consumed, true);

    const boardFinal = await (await fetch(baseUrl + '/api/board')).json();
    assert.equal(boardFinal.items['55'].status, 'Done');

    const reviewsData = await (await fetch(baseUrl + '/api/reviews?issueNumber=55')).json();
    assert.ok(reviewsData.findings.length >= 2);
    const containmentData = await (await fetch(baseUrl + '/api/containment')).json();
    assert.equal(containmentData.autonomousHalted, false);
    assert.equal(containmentData.protectedOwner.userId, 8624038);
  } finally {
    await srv.close();
    await new Promise(r => ollama.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  }
});
