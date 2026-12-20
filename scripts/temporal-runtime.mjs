// Loopback-only Temporal Server Docker runtime & HTTP API visibility client (#54, #10).
// Uses local cached temporalio/admin-tools image with persistent SQLite DB, zero paid services.
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export class TemporalRuntimeError extends Error {}
function fail(reason) { throw new TemporalRuntimeError(reason); }

const defaultContainer = 'pma-temporal-dev';
const defaultImage = 'temporalio/admin-tools:latest';

export function assertLoopbackTemporalUrl(rawUrl) {
  let u;
  try { u = new URL(rawUrl); } catch { fail('Invalid Temporal HTTP URL.'); }
  if (u.protocol !== 'http:' || (u.hostname !== '127.0.0.1' && u.hostname !== 'localhost'))
    fail('Temporal HTTP API URL must target loopback (127.0.0.1 or localhost).');
  return u.origin;
}

export async function temporalHealth(httpUrl = 'http://127.0.0.1:7243', fetchImpl = fetch) {
  const origin = assertLoopbackTemporalUrl(httpUrl);
  try {
    const res = await fetchImpl(`${origin}/api/v1/namespaces`, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return { reachable: false, status: res.status };
    const data = await res.json();
    return {
      reachable: true,
      namespaces: (data?.namespaces ?? []).map(n => n?.namespaceInfo?.name).filter(Boolean)
    };
  } catch (error) {
    return { reachable: false, error: error?.message ?? 'unreachable' };
  }
}

export async function startWorkflowRecord(httpUrl, { namespace = 'default', workflowId, workflowType = 'MilestoneWorkflow', taskQueue = 'pma-coord', input = {} }, fetchImpl = fetch) {
  const origin = assertLoopbackTemporalUrl(httpUrl);
  if (!workflowId || typeof workflowId !== 'string') fail('Valid workflowId is required.');
  const res = await fetchImpl(`${origin}/api/v1/namespaces/${encodeURIComponent(namespace)}/workflows/${encodeURIComponent(workflowId)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(5000),
    body: JSON.stringify({
      workflowType: { name: workflowType },
      taskQueue: { name: taskQueue },
      input: { payloads: [{ metadata: { encoding: Buffer.from('json/plain').toString('base64') }, data: Buffer.from(JSON.stringify(input)).toString('base64') }] }
    })
  });
  const body = await res.json();
  if (!res.ok) fail(`Temporal workflow start failed (${res.status}): ${body?.message ?? 'unknown'}`);
  return { workflowId, runId: body.runId, status: body.status };
}

export async function signalWorkflowRecord(httpUrl, { namespace = 'default', workflowId, runId, signalName, input = {} }, fetchImpl = fetch) {
  const origin = assertLoopbackTemporalUrl(httpUrl);
  const path = `${origin}/api/v1/namespaces/${encodeURIComponent(namespace)}/workflows/${encodeURIComponent(workflowId)}/signal/${encodeURIComponent(signalName)}`;
  const res = await fetchImpl(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(5000),
    body: JSON.stringify({
      workflowExecution: { workflowId, ...(runId ? { runId } : {}) },
      signalName,
      input: { payloads: [{ metadata: { encoding: Buffer.from('json/plain').toString('base64') }, data: Buffer.from(JSON.stringify(input)).toString('base64') }] }
    })
  });
  if (!res.ok) {
    const body = await res.text();
    fail(`Temporal workflow signal failed (${res.status}): ${body.slice(0, 200)}`);
  }
  return { signaled: true, signalName };
}

export async function terminateWorkflowRecord(httpUrl, { namespace = 'default', workflowId, runId, reason = 'Completed in deterministic coordinator' }, fetchImpl = fetch) {
  const origin = assertLoopbackTemporalUrl(httpUrl);
  const res = await fetchImpl(`${origin}/api/v1/namespaces/${encodeURIComponent(namespace)}/workflows/${encodeURIComponent(workflowId)}/terminate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(5000),
    body: JSON.stringify({
      workflowExecution: { workflowId, ...(runId ? { runId } : {}) },
      reason
    })
  });
  if (!res.ok) {
    const body = await res.text();
    fail(`Temporal workflow terminate failed (${res.status}): ${body.slice(0, 200)}`);
  }
  return { terminated: true, reason };
}

export async function listWorkflowRecords(httpUrl, namespace = 'default', fetchImpl = fetch) {
  const origin = assertLoopbackTemporalUrl(httpUrl);
  const res = await fetchImpl(`${origin}/api/v1/namespaces/${encodeURIComponent(namespace)}/workflows?query=`, {
    signal: AbortSignal.timeout(5000)
  });
  if (!res.ok) fail(`Temporal workflow query failed (${res.status}).`);
  const data = await res.json();
  return (data.executions ?? []).map(ex => ({
    workflowId: ex.execution?.workflowId,
    runId: ex.execution?.runId,
    type: ex.type?.name,
    status: ex.status,
    startTime: ex.startTime,
    closeTime: ex.closeTime
  }));
}

export async function getWorkflowHistory(httpUrl, workflowId, namespace = 'default', fetchImpl = fetch) {
  const origin = assertLoopbackTemporalUrl(httpUrl);
  if (!workflowId || typeof workflowId !== 'string') fail('Valid workflowId is required.');
  const res = await fetchImpl(`${origin}/api/v1/namespaces/${encodeURIComponent(namespace)}/workflows/${encodeURIComponent(workflowId)}/history`, {
    signal: AbortSignal.timeout(5000)
  });
  if (!res.ok) fail(`Temporal workflow history failed (${res.status}).`);
  const data = await res.json();
  return (data.history?.events ?? []).map(ev => ({
    eventId: ev.eventId,
    eventTime: ev.eventTime,
    eventType: ev.eventType
  }));
}

export async function startLocalTemporalDocker({
  containerName = defaultContainer,
  image = defaultImage,
  volumeName = 'pma-temporal-data',
  grpcPort = 7233,
  httpPort = 7243,
  uiPort = 8233
} = {}) {
  const httpUrl = `http://127.0.0.1:${httpPort}`;
  const current = await temporalHealth(httpUrl);
  if (current.reachable) return { started: false, alreadyRunning: true, httpUrl, uiUrl: `http://127.0.0.1:${uiPort}`, namespaces: current.namespaces };

  try { execFileSync('docker', ['rm', '-f', containerName], { stdio: 'ignore' }); } catch { /* ignore */ }
  execFileSync('docker', [
    'run', '-d', '--name', containerName,
    '-p', `127.0.0.1:${grpcPort}:7233`,
    '-p', `127.0.0.1:${httpPort}:7243`,
    '-p', `127.0.0.1:${uiPort}:8233`,
    '-v', `${volumeName}:/home/temporal`,
    '--entrypoint', 'temporal',
    image,
    'server', 'start-dev',
    '--ip', '0.0.0.0',
    '--port', '7233',
    '--http-port', '7243',
    '--ui-port', '8233',
    '--db-filename', '/home/temporal/temporal.db'
  ], { encoding: 'utf8', timeout: 20_000 });

  for (let i = 0; i < 40; i++) {
    const h = await temporalHealth(httpUrl);
    if (h.reachable) return { started: true, alreadyRunning: false, httpUrl, uiUrl: `http://127.0.0.1:${uiPort}`, namespaces: h.namespaces };
    await new Promise(r => setTimeout(r, 500));
  }
  fail('Temporal dev server container did not become healthy on loopback within 20s.');
}

export function stopLocalTemporalDocker(containerName = defaultContainer) {
  try {
    execFileSync('docker', ['stop', containerName], { encoding: 'utf8', timeout: 15_000 });
    execFileSync('docker', ['rm', containerName], { encoding: 'utf8', timeout: 10_000 });
    return { stopped: true, containerName };
  } catch {
    return { stopped: false, containerName };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const cmd = process.argv[2] ?? 'status';
  if (cmd === 'up') {
    console.log(JSON.stringify(await startLocalTemporalDocker(), null, 2));
  } else if (cmd === 'down') {
    console.log(JSON.stringify(stopLocalTemporalDocker(), null, 2));
  } else if (cmd === 'status') {
    const health = await temporalHealth('http://127.0.0.1:7243');
    const workflows = health.reachable ? await listWorkflowRecords('http://127.0.0.1:7243') : [];
    console.log(JSON.stringify({ ...health, workflowsCount: workflows.length, workflows: workflows.slice(0, 10) }, null, 2));
  } else {
    fail('Usage: node scripts/temporal-runtime.mjs <up|down|status>');
  }
}
