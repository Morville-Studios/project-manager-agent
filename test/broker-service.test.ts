import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { probeDenied } from '../scripts/broker-service.mjs';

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
