import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import {
  assertLoopbackTemporalUrl,
  listWorkflowRecords,
  signalWorkflowRecord,
  startWorkflowRecord,
  temporalHealth,
  terminateWorkflowRecord
} from '../scripts/temporal-runtime.mjs';

test('temporal-runtime enforces loopback URLs and manages workflow start/signal/list/terminate over HTTP', async () => {
  assert.throws(() => assertLoopbackTemporalUrl('https://temporal.example.com:7243'), /loopback/);
  assert.equal(assertLoopbackTemporalUrl('http://127.0.0.1:7243'), 'http://127.0.0.1:7243');

  const workflows = new Map();
  const srv = createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/api/v1/namespaces') {
        res.end(JSON.stringify({ namespaces: [{ namespaceInfo: { name: 'default' } }] }));
        return;
      }
      const wfMatch = url.pathname.match(/^\/api\/v1\/namespaces\/default\/workflows\/([^/]+)(?:\/(signal\/[^/]+|terminate))?$/);
      if (wfMatch) {
        const wfId = decodeURIComponent(wfMatch[1]);
        const op = wfMatch[2];
        if (!op && req.method === 'POST') {
          const rec = { execution: { workflowId: wfId, runId: 'run-1' }, type: { name: 'CoordinatedMilestoneWorkflow' }, status: 'WORKFLOW_EXECUTION_STATUS_RUNNING' };
          workflows.set(wfId, { ...rec, signals: [] });
          res.end(JSON.stringify({ runId: 'run-1', status: rec.status }));
          return;
        }
        if (op?.startsWith('signal/') && req.method === 'POST') {
          workflows.get(wfId).signals.push(op.slice('signal/'.length));
          res.end(JSON.stringify({}));
          return;
        }
        if (op === 'terminate' && req.method === 'POST') {
          workflows.get(wfId).status = 'WORKFLOW_EXECUTION_STATUS_TERMINATED';
          res.end(JSON.stringify({}));
          return;
        }
      }
      if (url.pathname === '/api/v1/namespaces/default/workflows') {
        res.end(JSON.stringify({ executions: [...workflows.values()] }));
        return;
      }
      res.writeHead(404).end();
    });
  });

  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const h = await temporalHealth(baseUrl);
    assert.equal(h.reachable, true);
    assert.deepEqual(h.namespaces, ['default']);

    const started = await startWorkflowRecord(baseUrl, { workflowId: 'wf-54' });
    assert.equal(started.runId, 'run-1');

    const sig = await signalWorkflowRecord(baseUrl, { workflowId: 'wf-54', runId: 'run-1', signalName: 'sec002_proposed' });
    assert.equal(sig.signaled, true);

    await terminateWorkflowRecord(baseUrl, { workflowId: 'wf-54', runId: 'run-1' });
    const list = await listWorkflowRecords(baseUrl);
    assert.equal(list.length, 1);
    assert.equal(list[0].status, 'WORKFLOW_EXECUTION_STATUS_TERMINATED');
  } finally {
    await new Promise(resolve => srv.close(() => resolve()));
  }
});
