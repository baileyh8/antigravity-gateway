'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { AccountStore } = require('../src/account-store');
const { ProxyManager } = require('../src/proxy-manager');
const { AccountPool } = require('../src/account-pool');
const { acquireDirectoryGuard } = require('../src/agy-file-lease');
const gateway = path.join(__dirname, '../antigravity-gateway.js');

function setup(t) {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-account-binding-'));
  t.after(() => fs.rmSync(configDir, { recursive: true, force: true }));
  const store = new AccountStore({ configDir, fsImpl: Object.create(fs) });
  const proxies = new ProxyManager({ configDir });
  const pool = new AccountPool({ store, proxyManager: proxies, providerFactory: () => ({}) });
  t.after(() => pool.stop());
  for (const id of ['a', 'b']) proxies.upsert({ id, url: 'http://127.0.0.1:1' });
  const account = store.save({ id: 'fixture', email: 'first@example.invalid', accessToken: 'before', enabled: false, weight: 7 }, { proxyId: 'a' });
  pool.reload();
  return { configDir, store, proxies, pool, account };
}

test('busy old binding rejects a replacement grant and a combined edit before mutation', t => {
  const { store, proxies, pool, account } = setup(t);
  const release = proxies.holdBinding(account.id, proxies.boundProxy(account.id));
  const replacement = { email: account.email, accessToken: 'updated' };
  assert.throws(() => store.save(replacement, { newGrant: true, proxyId: 'b' }), { status: 409 });
  assert.throws(() => pool.updateAccount(account.id, { enabled: true, weight: 3, proxyId: 'b' }), { status: 409 });
  assert.deepEqual(store.list(), [account]);
  assert.deepEqual(pool.entries.get(account.id).account, account);
  assert.deepEqual(proxies.snapshot().bindings, { fixture: 'a' });
  release();
  const result = pool.updateAccount(account.id, { enabled: true, weight: 3, proxyId: 'b' });
  assert.equal(result.proxyId, 'b');
  assert.equal(pool.entries.get(account.id).account.enabled, true);
  assert.equal(store.list()[0].weight, 3);
  assert.equal(proxies.boundProxy(account.id).id, 'b');
});

test('failure to write the credential rolls back the pending binding for existing and new accounts', t => {
  const { store, proxies, account } = setup(t);
  store.fs.renameSync = () => { throw Object.assign(new Error('synthetic write failure'), { code: 'ENOSPC' }); };
  for (const email of [account.email, 'new@example.invalid']) {
    assert.throws(() => store.save({ email, accessToken: 'updated' }, { newGrant: true, proxyId: 'b' }), { code: 'ENOSPC' });
  }
  assert.deepEqual(store.list(), [account]);
  assert.deepEqual(proxies.snapshot().bindings, { fixture: 'a' });
  assert.equal(JSON.parse(fs.readFileSync(proxies.file)).pendingBinding, undefined);
});

for (const phase of ['before-rename', 'after-rename']) {
  test('restart resolves the binding and grant after interruption ' + phase, async t => {
    const { configDir, account } = setup(t);
    const child = spawnSync(process.execPath, [path.join(__dirname, 'fixtures/interrupt-account-update.js'), configDir, phase], { encoding: 'utf8' });
    assert.equal(child.status, 71, child.stderr);
    const interrupted = JSON.parse(fs.readFileSync(path.join(configDir, 'proxies.json')));
    assert.equal(interrupted.version, 2);
    const journal = interrupted.pendingBinding;
    assert.deepEqual(Object.keys(journal).sort(), ['accountId', 'name', 'proxyId', 'revision']);
    const store = new AccountStore({ configDir });
    assert.throws(() => store.attachProxyManager(new ProxyManager({ configDir })), { status: 503 });
    const guard = await acquireDirectoryGuard(configDir);
    t.after(() => guard.close());
    const proxies = new ProxyManager({ configDir, directoryGuard: guard });
    const pool = new AccountPool({ store, proxyManager: proxies, providerFactory: () => ({}) });
    t.after(() => pool.stop());
    const committed = phase === 'after-rename';
    assert.equal(store.list().length, 1);
    const saved = store.list()[0];
    assert.equal(saved.accessToken, committed ? 'updated' : 'before');
    assert.equal(saved.email, committed ? 'renamed@example.invalid' : account.email);
    assert.equal(saved.enabled, false);
    assert.equal(saved.weight, 7);
    assert.equal(proxies.boundProxy('fixture').id, committed ? 'b' : 'a');
    assert.deepEqual(pool.entries.get('fixture').account, saved);
    const settled = JSON.parse(fs.readFileSync(proxies.file));
    assert.equal(settled.pendingBinding, undefined);
    assert.equal(settled.version, 1);
    assert.equal(fs.readdirSync(store.directory).filter(name => name.endsWith('.tmp')).length, 0);
  });
}

test('a committed change is usable when the final journal cleanup must be retried', t => {
  const { store, proxies, pool, account } = setup(t);
  const save = proxies.save.bind(proxies);
  proxies.save = next => {
    if (!next.pendingBinding) throw Object.assign(new Error('full'), { code: 'ENOSPC' });
    save(next);
  };
  pool.updateAccount(account.id, { enabled: true, weight: 4, proxyId: 'b' });
  assert.equal(pool.entries.get(account.id).account.enabled, true);
  assert.equal(proxies.boundProxy(account.id).id, 'b');
  assert.ok(JSON.parse(fs.readFileSync(proxies.file)).pendingBinding);
  assert.throws(() => store.update(account.id, { weight: 9 }), { code: 'ENOSPC' });
  proxies.save = save;
  store.update(account.id, { weight: 9 });
  assert.equal(proxies.boundProxy(account.id).id, 'b');
  assert.equal(JSON.parse(fs.readFileSync(proxies.file)).pendingBinding, undefined);
});

test('distinct identities with colliding filenames retain independent grants and exits', t => {
  const { store, proxies } = setup(t);
  const first = store.save({ email: 'demo+one@example.invalid', accessToken: 'first' }, { newGrant: true, proxyId: 'a' });
  const second = store.save({ email: 'demo-one@example.invalid', accessToken: 'second' }, { newGrant: true, proxyId: 'b' });
  assert.notEqual(first.id, second.id);
  assert.equal(store.list().length, 3);
  assert.throws(() => store.save({ id: first.id, email: second.email, accessToken: 'ambiguous' },
    { newGrant: true, proxyId: 'a' }), { code: 'account_identity_conflict' });
  for (const [account, target] of [[first, 'a'], [second, 'b']]) {
    assert.deepEqual(store.list().find(row => row.id === account.id), account);
    assert.equal(proxies.boundProxy(account.id).id, target);
  }
});

for (const phase of ['before-rename', 'after-rename']) {
  test('CLI queries do not clear a live account transaction ' + phase, t => {
    const { configDir, store } = setup(t);
    fs.writeFileSync(path.join(configDir, 'codex-models.json'), JSON.stringify({ data: [{ id: 'cached-fixture' }] }));
    fs.writeFileSync(path.join(configDir, 'claude-models.json'), JSON.stringify({ modelPicker: { options: [{ model: 'cached-fixture' }] } }));
    const child = spawnSync(process.execPath, [path.join(__dirname, 'fixtures/interrupt-account-update.js'), configDir, phase, 'inspect'], {
      encoding: 'utf8', timeout: 20000
    });
    assert.equal(child.status, 0, child.stderr);
    assert.equal(store.list()[0].accessToken, 'updated');
    const state = JSON.parse(fs.readFileSync(path.join(configDir, 'proxies.json')));
    assert.deepEqual(state.bindings, { fixture: 'b' });
    assert.equal(state.version, 1);
    assert.equal(state.pendingBinding, undefined);
  });
}

test('normal stats and model catalog queries work alongside a live directory owner', async t => {
  const { configDir } = setup(t);
  const guard = await acquireDirectoryGuard(configDir);
  t.after(() => guard.close());
  fs.writeFileSync(path.join(configDir, 'codex-models.json'), JSON.stringify({ data: [{ id: 'cached-fixture' }] }));
  fs.writeFileSync(path.join(configDir, 'claude-models.json'), JSON.stringify({ modelPicker: { options: [{ model: 'cached-fixture' }] } }));
  for (const option of ['stats', '--models', '--claude-config']) {
    const result = spawnSync(process.execPath, [gateway, option], {
      env: { ...process.env, ANTIGRAVITY_GATEWAY_CONFIG_DIR: configDir }, encoding: 'utf8', timeout: 6000
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, option === 'stats' ? /账号状态: 0\/1 可用/ : /cached-fixture/);
  }
});

test('catalog commands still perform fresh discovery when the directory is idle', t => {
  const { configDir } = setup(t);
  for (const option of ['--models', '--claude-config']) {
    const env = { ...process.env, ANTIGRAVITY_GATEWAY_CONFIG_DIR: configDir,
      ANTIGRAVITY_GATEWAY_TRANSPORT: 'agy', ANTIGRAVITY_CLI_PATH: process.execPath,
      ANTIGRAVITY_CLI_PREFIX_ARGS: JSON.stringify([path.join(__dirname, 'fixtures/fake-agy.js')]) };
    const result = spawnSync(process.execPath, [gateway, option], { env, encoding: 'utf8', timeout: 6000 });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /gemini-test-high/);
    assert.doesNotMatch(result.stderr, /最近保存|上次保存/);
  }
});
