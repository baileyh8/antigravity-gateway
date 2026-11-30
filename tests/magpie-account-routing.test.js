'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { AccountPool } = require('../src/account-pool');
const { AccountStore } = require('../src/account-store');
const { ExecutionSlots, WaitBudget } = require('../src/admission-control');
const { ProxyManager } = require('../src/proxy-manager');
const { createAccountRouting } = require('../plugins/magpie/account-routing');

const model = 'gemini-test';
function fixture(t, { handoffMs, send = async (id) => ({ text: id, toolCalls: [], usage: {} }) } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-host-selection-'));
  const store = new AccountStore({ configDir: dir });
  const proxy = new ProxyManager({ configDir: dir, requireBinding: true });
  const quota = {};
  const visits = [];
  const discoveries = [];
  for (const [id, remaining] of [['a', .75], ['b', .4], ['c', .98]]) {
    store.save({ id, email: id + '@example.invalid', accessToken: 'fixture', enabled: true });
    proxy.upsert({ id, url: 'http://127.0.0.1:1' });
    proxy.bind(id, id);
    quota[id] = { groups: [{ id: 'gemini', buckets: [{ window: 'weekly', remainingFraction: remaining }] }] };
  }
  const pool = new AccountPool({ store, providerFactory: row => ({
    listModels: async () => { discoveries.push(row.id); return [model]; }, send: async (_request, _model, options) => { visits.push(row.id); return send(row.id, options); }
  }) });
  pool.quotaManager = { getSchedulingSnapshot: id => quota[id], get: id => quota[id], peek: id => quota[id] };
  pool.admission = new ExecutionSlots({ accountLimit: 5, limit: 60, budget: new WaitBudget() });
  const router = createAccountRouting(pool, proxy, { handoffMs });
  t.after(() => { router.close(); pool.stop(); fs.rmSync(dir, { force: true, recursive: true }); });
  const plan = (accounts = ['a', 'b', 'c'], options = {}) => router.selectAccount({ accounts, model, session: 's', ...options });
  const use = (ticket, id, options = {}) => router.dispatch(async () => ({ metadata: { routingId: id } }),
    { 'x-magpie-account-ticket': ticket, 'x-magpie-session': 's' }, {}, model, options);
  return { plan, use, pool, proxy, quota, router, store, visits, discoveries };
}

test('only offered accounts can be reserved; mismatched and replayed tickets cannot dispatch', async t => {
  const { plan, use, visits, pool, router, discoveries } = fixture(t);
  await assert.rejects(router.dispatch(() => assert.fail('looked up login without a ticket'), {}, {}, model), {
    code: 'host_account_selection_required'
  });
  const { index, ticket } = await plan(['b', 'a']);
  assert.equal(index, 1);
  assert.deepEqual(discoveries.sort(), ['a', 'b']);
  await assert.rejects(use(ticket, 'c'), { status: 503 });
  assert.equal((await use(ticket, 'a')).accountId, 'a');
  await assert.rejects(use(ticket, 'a'), { status: 503 });
  await assert.rejects(plan([]), { status: 503 });
  await assert.rejects(plan(['a', 'a']), { status: 503 });
  assert.deepEqual(visits, ['a']);
  assert.equal(pool.admission.active, 0);
});

test('successful turns rotate at 20 or 5; busy bookings spill over atomically', async t => {
  const { plan, use, quota, router, pool } = fixture(t);
  for (const turns of [20, 5]) {
    const scope = 'caller-' + turns;
    if (turns === 5) for (const id of ['a','b','c']) quota[id].groups[0].buckets[0].remainingFraction = {a:.18,b:.15,c:.2}[id];
    for (let i = 0; i <= turns; i++) {
      const p = await plan(undefined, { scope });
      const want = i === turns ? 'a' : 'c';
      assert.equal(['a','b','c'][p.index], want);
      await use(p.ticket, want);
    }
  }
  const held = await Promise.all(Array.from({ length: 6 }, () => plan(undefined, { session: '' })));
  assert.deepEqual(held.map(p => p.index), [2,2,2,2,2,0]);
  for (const p of held) router.cancelSelection(p.ticket);
  assert.equal(pool.admission.active, 0);
});

test('paused, switched-egress, withdrawn-quota and expired reservations release without dispatch', async t => {
  const { plan, use, store, pool, proxy, quota, visits } = fixture(t, { handoffMs: 30 });
  const p = await plan(['b']);
  store.update('b', { enabled: false }); pool.reload();
  await assert.rejects(use(p.ticket,'b'));
  const swap = await plan(['c']);
  proxy.bind('c','a');
  await assert.rejects(use(swap.ticket,'c'));
  const floor = await plan(['a']);
  quota.a.groups[0].buckets[0].remainingFraction = .05;
  await assert.rejects(use(floor.ticket,'a'), { code:'quota_reserve_reached' });
  const stale = await plan(['c']);
  await new Promise(resolve => setTimeout(resolve,50));
  await assert.rejects(use(stale.ticket,'c'));
  assert.equal(pool.admission.active,0);
  assert.deepEqual(visits, []);
});

test('pinned dispatch locks its proxy through completion and never retries on another account', async t => {
  let release;
  let started;
  const began = new Promise(resolve => { started = resolve; });
  const { plan, use, pool, proxy, visits } = fixture(t, { send: async () => {
    started();
    await new Promise(resolve => { release = resolve; });
    throw Object.assign(new Error('fixture upstream refusal'), {status:403});
  } });
  const p = await plan(['a']);
  const call=use(p.ticket,'a');
  await began;
  assert.throws(() => proxy.bind('a','c'), {status:409});
  assert.throws(() => proxy.upsert({id:'a',url:'http://127.0.0.1:2'}), {status:409});
  release();
  await assert.rejects(call, {status:403});
  assert.deepEqual(visits,['a']);
  proxy.bind('a',null);
  await assert.rejects(proxy.accountFetch('a', () => assert.fail('unbound dispatch'))('http://fixture.invalid'),{status:503});
  assert.equal(pool.admission.active,0);
});

test('cancelling a queued reservation or closing the router leaves no runnable work', async t => {
  const { plan, pool, router, visits } = fixture(t);
  pool.admission.accountLimit=1;
  const held=await plan(['a']);
  const controller=new AbortController();
  const queued=plan(['a'],{signal:controller.signal});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(pool.admission.waiters.length,1);
  controller.abort();
  await assert.rejects(queued);
  assert.equal(pool.admission.waiters.length,0);
  router.close();
  router.cancelSelection(held.ticket);
  assert.equal(pool.admission.active,0);
  assert.deepEqual(visits,[]);
});

test('affinity is scoped to the caller; another session cannot consume its booking', async t => {
  const { plan, use, router } = fixture(t);
  const first = await plan(['b'], { scope: 'first-key' });
  await assert.rejects(router.dispatch(async () => ({ metadata: { routingId: 'b' } }), {
    'x-magpie-account-ticket': first.ticket, 'x-magpie-session': 'different'
  }, {}, model), { status: 503 });
  await use(first.ticket, 'b');
  const next = await plan(undefined, { scope: 'other-key' });
  assert.equal(next.index, 2);
  router.cancelSelection(next.ticket);
  const same = await plan(undefined, { scope: 'first-key' });
  assert.equal(same.index, 1);
});

test('an unknown or withdrawn model grant cannot reach the bound proxy', async t => {
  const { plan, use, pool, visits } = fixture(t);
  const booked = await plan(['a']);
  pool.recordModelCatalog(pool.entries.get('a'), []);
  await assert.rejects(use(booked.ticket, 'a'), { status: 503 });
  await assert.rejects(plan(['a']), { status: 503 });
  const alternative = await plan(['a', 'b']);
  assert.equal(alternative.index, 1);
  await use(alternative.ticket, 'b');
  assert.deepEqual(visits, ['b']);
});

test('shutdown cancels an in-flight send and releases its proxy and account slot', async t => {
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  const { plan, use, proxy, pool, router } = fixture(t, {
    send: async (_id, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      started();
    })
  });
  const grant = await plan(['a']);
  const call = use(grant.ticket, 'a');
  await ready;
  router.close();
  await assert.rejects(call, { name: 'AbortError' });
  assert.equal(pool.admission.active, 0);
  proxy.bind('a', 'c');
});
