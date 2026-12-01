'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { KeyStore } = require('../src/key-store');
const { ModelSettings } = require('../src/model-settings');
const { HOUR_MS, UsageStore } = require('../src/usage-store');

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-store-recovery-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function recover(file, ...args) {
  const result = spawnSync(process.execPath, [path.resolve(__dirname, '../src/recover-store.js'), file, ...args], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
}

test('key management stages writes and preserves credentials, restrictions and previous usage after an error', (t) => {
  const configDir = temp(t);
  const file = path.join(configDir, 'api-keys.json');
  let rejectCommit = false;
  const fsImpl = { ...fs, renameSync(from, to) {
    if (rejectCommit && to === file) throw Object.assign(new Error('full'), { code: 'ENOSPC' });
    fs.renameSync(from, to);
  } };
  const config = { configDir, fsImpl, multiKey: true, pepper: 'fixture-pepper' };
  const store = new KeyStore(config);
  t.after(() => store.stop());
  rejectCommit = true;
  assert.throws(() => store.create({ name: 'unissued' }), { code: 'ENOSPC' });
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(file + '.bak'), false);
  assert.deepEqual(store.list(), []);
  rejectCommit = false;
  const { key, secret } = store.create({ name: 'original', models: ['model-a'], quota: { requests: 2 } });
  const id = key.id;
  const read = () => store.list()[0];
  const disk = fs.readFileSync(file, 'utf8');
  assert.throws(() => store.update(id, { enabled: false, expiresAt: 'bad' }));
  assert.equal(read().enabled, true);
  rejectCommit = true;
  for (const write of [
    () => store.create({ name: 'second' }), () => store.update(id, { enabled: false }),
    () => store.roll(id), () => store.resetUsage(id), () => store.remove(id)
  ]) assert.throws(write, { code: 'ENOSPC' });
  assert.equal(store.list().length, 1);
  assert.equal(store.authenticate({ headers: { authorization: 'Bearer ' + secret }, socket: {} }).context.id, id);
  assert.equal(fs.readFileSync(file, 'utf8'), disk);
  store.flush();
  rejectCommit = false;
  store.update(id, { enabled: false });
  store.update(id, { note: 'keep disabled' });
  const corrupt = disk.replace('"models":["model-a"]', '"models":{}');
  fs.writeFileSync(file, corrupt);
  assert.throws(() => new KeyStore(config), { code: 'invalid_store' });
  assert.throws(() => store.remove(id), { code: 'store_changed' });
  store.stop();
  assert.equal(fs.readFileSync(file, 'utf8'), corrupt);
  recover(file, '--check');
  recover(file, '--restore');
  const loaded = new KeyStore(config);
  t.after(() => loaded.stop());
  assert.equal(loaded.list()[0].enabled, false);
  assert.deepEqual(loaded.list()[0].models, ['model-a']);
  assert.equal(fs.readdirSync(configDir).filter((name) => name.includes('before-recovery')).length, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(configDir, 'store-recovery.jsonl'), 'utf8').trim().split('\n').at(-1)).status, 'restored');
});

test('model policy fails closed on unreadable, truncated or malformed state and refuses stale writer updates', (t) => {
  const configDir = temp(t);
  const settings = new ModelSettings({ configDir });
  settings.update('a', { enabled: false, aliases: ['off-a'] });
  settings.update('b', { enabled: true });
  const file = settings.file;
  const backup = fs.readFileSync(file + '.bak', 'utf8');
  const denied = { ...fs, readFileSync() { throw Object.assign(new Error('denied'), { code: 'EACCES' }); } };
  assert.throws(() => new ModelSettings({ configDir, fsImpl: denied }), { code: 'EACCES' });
  for (const data of ['{', 'null', '[]', '{"version":1,"aliases":{},"models":{"a":{"enabled":"false"}}}', '{"version":1,"aliases":{"old":"a"},"models":{}}']) {
    fs.writeFileSync(file, data);
    assert.throws(() => new ModelSettings({ configDir }), { code: 'invalid_store' });
    assert.throws(() => settings.update('a', { enabled: true }), { code: 'store_changed' });
    assert.equal(settings.isDisabled('a'), true);
    assert.equal(fs.readFileSync(file, 'utf8'), data);
    assert.equal(fs.readFileSync(file + '.bak', 'utf8'), backup);
  }
  fs.unlinkSync(file);
  assert.throws(() => new ModelSettings({ configDir }), /backup exists/);
  recover(file, '--restore');
  assert.equal(new ModelSettings({ configDir }).isDisabled('a'), true);
});

test('v2 migration and interrupted day/manifest writes keep both ledger generations readable', (t) => {
  const configDir = temp(t);
  const file = path.join(configDir, 'usage', 'usage-state.json');
  let now = Date.UTC(2026, 9, 2, 2);
  let rejectManifest = false;
  const fsImpl = { ...fs, renameSync(from, to) {
    if (rejectManifest && to === file) throw Object.assign(new Error('interrupted'), { code: 'ENOSPC' });
    fs.renameSync(from, to);
  } };
  const options = { configDir, fsImpl, now: () => now };
  const fixture = new UsageStore(options);
  function record(store) {
    store.recordClientRequest();
    store.recordUpstream({ model: 'm', accountId: 'a', usage: { total_tokens: 7 } });
    store.recordRequestMetrics({ model: 'm', account: 'a', latencyMs: 11 });
  }
  for (let i = 0; i < 3; i++) { record(fixture); now += 24 * HOUR_MS; }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const v2 = JSON.stringify(fixture.state);
  fs.writeFileSync(file, v2);
  const store = new UsageStore(options);
  const before = structuredClone(store.summary({ live: true, detailed: true }));
  rejectManifest = true;
  assert.equal(store.safeSave(), false);
  assert.equal(fs.readFileSync(file, 'utf8'), v2);
  assert.equal(new UsageStore(options).summary({ live: true }).lifetime.clientRequests, 3);
  rejectManifest = false;
  assert.equal(store.safeSave(), true);
  assert.equal(fs.readFileSync(file + '.bak', 'utf8'), v2);
  const readManifest = () => JSON.parse(fs.readFileSync(file));
  const migrated = readManifest();
  assert.equal(migrated.version, 3);
  assert.equal(Object.keys(migrated.days).length, 3);
  const reloaded = new UsageStore(options).summary({ live: true, detailed: true });
  for (const field of ['lifetime', 'byModel', 'byAccount', 'hourlyByAccount', 'hourlyByModel', 'hourlyByAccountModel', 'byAccountModel']) {
    assert.deepEqual(reloaded[field], before[field]);
  }
  now -= 24 * HOUR_MS;
  record(store);
  rejectManifest = true;
  const lastSuccess = store.summary().persistence;
  assert.equal(lastSuccess.lastSavedAt, migrated.savedAt);
  assert.ok(Number.isFinite(lastSuccess.lastSaveDurationMs));
  assert.equal(store.safeSave(), false);
  assert.deepEqual(store.summary().persistence, { ...lastSuccess, lastError: { code: 'ENOSPC', at: new Date(now).toISOString() } });
  assert.deepEqual(readManifest(), migrated);
  assert.equal(store.state.savedAt, migrated.savedAt);
  rejectManifest = false;
  assert.equal(store.safeSave(), true);
  const next = readManifest();
  assert.equal(store.summary().persistence.lastError, null);
  const { usageSummary } = require('../src/admin-api');
  assert.deepEqual(usageSummary({ usageStore: store }, { now, days: 1 }).persistence, store.summary().persistence);
  const changedDays = Object.keys(next.days).filter((day) => next.days[day] !== migrated.days[day]);
  assert.deepEqual(changedDays, ['2026-10-04']);
  assert.equal(fs.readdirSync(path.join(path.dirname(file), 'days')).length, 4);
  fs.writeFileSync(file, '{truncated');
  const shardDirectory = path.join(path.dirname(file), 'days');
  const priorFiles = fs.readdirSync(shardDirectory);
  record(store);
  store.tick();
  assert.equal(store.stop(), false);
  assert.deepEqual(fs.readdirSync(shardDirectory), priorFiles);
  assert.throws(() => new UsageStore(options), { code: 'invalid_store' });
  assert.equal(fs.readFileSync(file, 'utf8'), '{truncated');
  recover(file, '--restore');
  const restored = new UsageStore(options);
  assert.deepEqual(restored.summary({ live: true, detailed: true }).hourlyByAccountModel, before.hourlyByAccountModel);
  const output = path.join(configDir, 'downgrade.json');
  recover(file, '--export-usage-v2', output);
  const exported = JSON.parse(fs.readFileSync(output));
  assert.equal(exported.version, 2);
  assert.deepEqual(exported.hourlyByModel, before.hourlyByModel);
  assert.equal(exported.days, undefined);
});

test('referenced day files may not disappear, be truncated, or be replaced in a running ledger', (t) => {
  const configDir = temp(t);
  const store = new UsageStore({ configDir });
  store.recordClientRequest();
  store.save();
  const dir = path.join(path.dirname(store.file), 'days');
  const [name] = fs.readdirSync(dir);
  const day = path.join(dir, name);
  const original = fs.readFileSync(day);
  fs.writeFileSync(day, 'broken');
  assert.throws(() => new UsageStore({ configDir }), /checksum/);
  store.recordClientRequest();
  assert.equal(store.safeSave(), false);
  assert.equal(fs.readFileSync(day, 'utf8'), 'broken');
  fs.rmSync(day);
  assert.throws(() => new UsageStore({ configDir }), { code: 'ENOENT' });
  fs.writeFileSync(day, original);
  const restored = new UsageStore({ configDir });
  assert.equal(restored.state.lifetime.clientRequests, 1);
  restored.recordClientRequest();
  restored.save();
  assert.equal(new UsageStore({ configDir }).state.lifetime.clientRequests, 2);
});

test('legacy v2 documents can omit breakdowns, but invalid present fields block migration', (t) => {
  const configDir = temp(t);
  const store = new UsageStore({ configDir });
  store.recordClientRequest();
  const file = store.file;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const legacy = { version: 2, lifetime: { clientRequests: 1 }, hourly: { [Object.keys(store.state.hourly)[0]]: { totalTokens: 9 } } };
  fs.writeFileSync(file, JSON.stringify({ ...legacy, byAccount: null }));
  assert.throws(() => new UsageStore({ configDir }), { code: 'invalid_store' });
  fs.writeFileSync(file, JSON.stringify(legacy));
  const migrated = new UsageStore({ configDir });
  migrated.recordClientRequest();
  migrated.save();
  assert.equal(JSON.parse(fs.readFileSync(file + '.bak')).lifetime.clientRequests, 1);
  const current = new UsageStore({ configDir });
  assert.equal(current.state.lifetime.clientRequests, 2);
  assert.deepEqual(current.state.byAccountModel, {});
  assert.equal(Object.values(current.state.hourly)[0].clientRequests, 1);
  assert.equal(Object.values(current.state.hourly)[0].totalTokens, 9);
});

test('recovery and v2 export preserve POSIX ownership before publishing each file', { skip: process.platform === 'win32' }, (t) => {
  const dir = temp(t);
  const { run } = require('../src/recover-store');
  t.mock.method(console, 'log', () => {});
  const ownerByInode = new Map();
  const inode = (stat) => stat.dev + ':' + stat.ino;
  const inodes = new Set(); // Keep reference files alive to avoid inode reuse in this synthetic filesystem view.
  function assign(file, uid, gid) {
    const stat = fs.lstatSync(file);
    ownerByInode.set(inode(stat), { uid, gid });
    const fd = fs.openSync(file, 'r');
    inodes.add(fd);
  }
  t.after(() => { for (const fd of inodes) fs.closeSync(fd); });
  let refuseChown = false;
  const io = { ...fs,
    lstatSync(file) {
      const stat = fs.lstatSync(file);
      return Object.assign(stat, ownerByInode.get(inode(stat)));
    },
    chownSync(file, uid, gid) {
      if (refuseChown) throw Object.assign(new Error('permission denied'), { code: 'EPERM' });
      assign(file, uid, gid);
    }
  };
  const usage = new UsageStore({ configDir: dir });
  usage.recordClientRequest();
  usage.save();
  assign(usage.file, 910, 911);
  assign(usage.file + '.bak', 920, 921);
  const output = path.join(dir, 'v2.json');
  refuseChown = true;
  assert.throws(() => run([usage.file, '--export-usage-v2', output], io), { code: 'EPERM' });
  assert.equal(fs.existsSync(output), false);
  refuseChown = false;
  run([usage.file, '--export-usage-v2', output], io);
  assert.deepEqual([io.lstatSync(output).uid, io.lstatSync(output).gid], [910, 911]);
  fs.writeFileSync(usage.file, '{truncated');
  refuseChown = true;
  assert.throws(() => run([usage.file, '--restore'], io), { code: 'EPERM' });
  assert.equal(fs.readFileSync(usage.file, 'utf8'), '{truncated');
  refuseChown = false;
  run([usage.file, '--restore'], io);
  assert.deepEqual([io.lstatSync(usage.file).uid, io.lstatSync(usage.file).gid], [910, 911]);
  fs.unlinkSync(usage.file);
  run([usage.file, '--restore'], io);
  assert.deepEqual([io.lstatSync(usage.file).uid, io.lstatSync(usage.file).gid], [920, 921]);
});
