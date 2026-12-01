'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { accountUsage } = require('../plugins/magpie/account-usage');
const { QuotaManager } = require('../src/quota-manager');

function fixture(supportedModels) {
  const now = Date.parse('2030-01-01T00:00:00Z');
  const future = new Date(now + 60_000).toISOString();
  const quotaManager = new QuotaManager({ configDir: '/unused', now: () => now,
    fsImpl: { readFileSync: () => '{}' } });
  quotaManager.snapshots.slot = { expiresAt: future, groupsExpiresAt: future, plan: 'Example', groups: [
    { id: 'gemini-argon-wtu', buckets: [{ window: '5h', remainingFraction: 0.9 }] },
    { id: 'gemini', buckets: [{ id: 'gemini-5h', remainingFraction: 0, resetTime: future },
      { window: 'weekly', remainingFraction: 1 }, { window: 'unknown', remainingFraction: 1 }] },
    { id: '3p', buckets: [{ id: '3p-weekly', remainingFraction: 0.5 }] }
  ] };
  const pool = { entries: new Map([['slot', { account: { email: 'quota@example.invalid', enabled: false },
    supportedModels }]]), quotaManager };
  const read = (id = 'slot') => accountUsage(pool, async () => ({ metadata: { routingId: id } }));
  return { read, snapshot: quotaManager.snapshots.slot };
}

test('cached windows belong to the selected login and the exact granted models in the shared pool', async () => {
  const { read } = fixture(new Set(['gemini-fixture', 'gemini-4-argon-high', 'claude-fixture']));
  const usage = await read();
  assert.equal(usage.user, 'quota@example.invalid');
  assert.equal(usage.plan, 'Example');
  assert.deepEqual(usage.windows.map(w => [w.pool, w.name, w.used, w.span]), [
    ['Gemini', '5 hours', 100, 18000], ['Gemini', '7 days', 0, 604800], ['Claude/GPT', '7 days', 50, 604800]
  ]);
  assert.deepEqual(usage.windows[0].models, ['gemini-fixture','gemini-4-argon-high']);
  assert.deepEqual(usage.windows[2].models, ['claude-fixture']);
  assert.equal(usage.windows[0].resetsAt, '2030-01-01T00:01:00.000Z');
  assert.deepEqual((await read('other')).windows, []);
});

test('stale, missing and malformed readings cannot masquerade as current percentages', async () => {
  const { read, snapshot } = fixture(null);
  snapshot.groups = [{ id:'gemini', buckets:[{window:'weekly',remainingFraction:null}] }];
  assert.deepEqual((await read()).windows, []);
  snapshot.groups[0].buckets[0].remainingFraction = 0;
  assert.equal((await read()).windows[0].aside, true);
  snapshot.groupsExpiresAt = '2029-12-31T00:00:00Z';
  const stale = await read();
  assert.deepEqual(stale.windows, []);
  assert.ok(stale.error);
});
