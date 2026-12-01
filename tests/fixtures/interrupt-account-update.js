'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { AccountStore } = require('../../src/account-store');
const { ProxyManager } = require('../../src/proxy-manager');
const { acquireDirectoryGuard } = require('../../src/agy-file-lease');

const [configDir, phase, mode] = process.argv.slice(2);
const gateway = path.resolve(__dirname, '../../antigravity-gateway.js');
const recovery = path.resolve(__dirname, '../../src/recover-account-binding.js');

function atRename() {
  if (mode !== 'inspect') process.exit(71);
  const before = fs.readFileSync(path.join(configDir, 'proxies.json'));
  const files = fs.readdirSync(path.join(configDir, 'accounts')).sort();
  function check(args, status, message) {
    const result = spawnSync(process.execPath, args, {
      env: { ...process.env, ANTIGRAVITY_GATEWAY_CONFIG_DIR: configDir }, encoding: 'utf8', timeout: 6000
    });
    assert.equal(result.status, status, result.stderr);
    assert.match(result.stdout + result.stderr, message);
  }
  check([gateway, '--stats'], 1, /等待持锁恢复/);
  check([gateway, '--models'], 0, /cached-fixture/);
  check([gateway, '--claude-config'], 0, /cached-fixture/);
  check([gateway, '--codex-catalog-path'], 0, /codex-models\.json/);
  check([recovery, configDir], 1, /独占/);
  assert.deepEqual(fs.readFileSync(path.join(configDir, 'proxies.json')), before);
  assert.deepEqual(fs.readdirSync(path.join(configDir, 'accounts')).sort(), files);
}

async function main() {
  const guard = await acquireDirectoryGuard(configDir);
  try {
    const fsImpl = Object.create(fs);
    const store = new AccountStore({ configDir, fsImpl });
    store.attachProxyManager(new ProxyManager({ configDir, directoryGuard: guard }));
    fsImpl.renameSync = (source, target) => {
      if (path.dirname(target) === store.directory && phase === 'before-rename') atRename();
      fs.renameSync(source, target);
      if (path.dirname(target) === store.directory && phase === 'after-rename') atRename();
    };
    store.save({ id: 'fixture', email: 'renamed@example.invalid', accessToken: 'updated' }, { newGrant: true, proxyId: 'b' });
  } finally { guard.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
