// Run with Bun from a freshly installed consumer. Resolve every dependency
// through the installed package, including the platform-specific Go helper.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';

const requireInstalled = createRequire(resolve('package.json'));
const entry = requireInstalled.resolve('magpie-agy-embedded');
const { AgyEmbedded } = await import(pathToFileURL(entry).href);
const temp = mkdtempSync(join(tmpdir(), 'agy-package-smoke-'));
const socket = createServer().listen(0, '127.0.0.1');
await once(socket, 'listening');
const { port } = socket.address();
await new Promise(resolve => socket.close(resolve));
try {
  const plugin = await AgyEmbedded({}, { dataDir: temp, port });
  assert.equal(plugin.provider.id, 'agyembedded');
  const response = await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(response.status, 200);
  assert.match(await response.text(), /AGY/);
  assert.deepEqual(await plugin.provider.models(null, { auth: null }), {});
  // Exercise the same graceful shutdown handler used by the Magpie host.
  process.once('exit', () => rmSync(temp, { recursive: true, force: true }));
  process.kill(process.pid, 'SIGTERM');
} catch (error) {
  rmSync(temp, { recursive: true, force: true });
  throw error;
}
