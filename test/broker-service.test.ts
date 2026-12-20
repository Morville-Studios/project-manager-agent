import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { probeDenied, runDummyCommGate } from '../scripts/broker-service.mjs';

test('network probe fails when forbidden loopback is actually reachable', async () => {
  const server = createServer(socket => socket.end());
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    await assert.rejects(() => probeDenied(address.port), /Forbidden loopback connection succeeded/);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});
test('network probe rejects invalid port', () => {
  assert.throws(() => probeDenied(0), /Invalid probe port/);
});
test('broker-deploy.sh uses valid systemd-run --setenv syntax instead of SetEnvironment', () => {
  const script = readFileSync(new URL('../scripts/broker-deploy.sh', import.meta.url), 'utf8');
  assert.ok(!script.includes('SetEnvironment='));
  assert.ok(script.includes('--setenv="OWNER_CONFIRMED_SERVICE_EXIT_MS=$exit_ms"'));
});
test('broker-deploy.sh defaults to strict owner confirmation prompts while supporting --dev-prompts and local branch confirmation', () => {
  const script = readFileSync(new URL('../scripts/broker-deploy.sh', import.meta.url), 'utf8');
  assert.ok(!script.includes('Use reviewed merged main.'));
  assert.ok(script.includes('strict_prompts="${PMA_STRICT_PROMPTS:-1}"'));
  assert.ok(script.includes('--dev-prompts'));
  assert.ok(script.includes('git -C "$repo" rev-parse --verify HEAD'));
  assert.ok(script.includes('status --porcelain --untracked-files=no'));
  assert.ok(script.includes('--strict-prompts'));
  assert.ok(script.includes('confirm_action DEPLOY'));
  assert.ok(script.includes('Type DEPLOY to approve the root-owned deployment of ${current_branch} (${short_sha}): '));
});
test('runDummyCommGate passes two consecutive invocations (initial run + restart/replay after completion)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pma-dummy-restart-'));
  chmodSync(dir, 0o700);
  const stateFile = join(dir, 'comm-state.json');
  try {
    await runDummyCommGate(stateFile);
    await runDummyCommGate(stateFile);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
