// One-shot trusted service entrypoint, installed only into a root-owned directory.
import { accessSync, constants, lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createConnection } from 'node:net';
import { pathToFileURL } from 'node:url';
import { BrokerError, verifyDeveloperInstallation } from './credential-broker.ts';

const dummy = 'AI-BOX-BROKER-DEPLOYMENT-DUMMY';
function checkIdentity() {
  if (!process.getuid || process.getuid() === 0) throw new Error('Identity check failed.');
  const groups = new Set(process.getgroups?.() ?? []);
  for (const line of readFileSync('/etc/group', 'utf8').split('\n')) {
    const [name, , gid] = line.split(':');
    if (['sudo', 'wheel', 'docker', 'lxd', 'incus', 'ollama', 'adm'].includes(name) && groups.has(Number(gid)))
      throw new Error('Privileged group detected.');
  }
  let readable = false;
  try { accessSync('/var/lib/systemd/credential.secret', constants.R_OK); readable = true; } catch { /* expected */ }
  if (readable) throw new Error('Host key readable.');
}

function readCredential() {
  const dir = process.env.CREDENTIALS_DIRECTORY;
  if (!dir?.startsWith('/run/credentials/') || !lstatSync(dir).isDirectory()) throw new Error('Service credentials required.');
  const path = join(dir, 'developer-app-key');
  const info = lstatSync(path);
  if (!info.isFile() || info.size < 1 || info.size > 16384) throw new Error('Invalid credential file.');
  return readFileSync(path);
}

export function probeDenied(port: number): Promise<void> {
  if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid probe port.');
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    const timer = setTimeout(() => { socket.destroy(); resolve(); }, 2000);
    socket.once('connect', () => { clearTimeout(timer); socket.destroy(); reject(new Error('Forbidden loopback connection succeeded.')); });
    socket.once('error', (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      socket.destroy();
      if (error.code === 'EACCES' || error.code === 'EPERM' || error.code === 'ETIMEDOUT') resolve();
      else reject(new Error('Network denial probe inconclusive.'));
    });
  });
}

async function main() {
  const [mode, port, ...extra] = process.argv.slice(2);
  if (extra.length || (mode !== '--self-test' && mode !== '--verify-read-only') || (mode === '--verify-read-only' && port !== undefined))
    throw new Error('Invalid service mode.');
  checkIdentity();
  const key = readCredential();
  try {
    if (mode === '--self-test') {
      if (!key.equals(Buffer.from(dummy))) throw new Error('Wrong dummy credential.');
      await probeDenied(Number(port));
      console.log('PASS: Broker Node service identity, dummy credential, host-key denial and unrelated loopback denial.');
    } else {
      if (key.equals(Buffer.from(dummy))) throw new Error('Real verification cannot use dummy credential.');
      const receipt = await verifyDeveloperInstallation(key);
      console.log('PASS: Developer App read-only verification; sanitized receipt: ' + JSON.stringify(receipt));
    }
  } finally { key.fill(0); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    // Only the broker's deliberately sanitized errors may be shown.
    console.error('Broker service stopped: ' + (error instanceof BrokerError ? error.message : 'Identity, credential, network or runtime validation failed.'));
    process.exitCode = 1;
  });
}
