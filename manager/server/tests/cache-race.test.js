'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

test('a GET from before a successful mutation cannot replace or evict the new read', async t => {
  process.env.AGY_ADMIN_TOKEN = 'fixture-token';
  const gateway = require('../src/gateway');
  const readers = [];
  const reply = value => Response.json({ ok: true, data: value });
  t.mock.method(globalThis, 'fetch', (url, options) => options.method === 'GET'
    ? new Promise(resolve => readers.push(value => resolve(reply(value))))
    : Promise.resolve(reply({})));
  const oldRead = gateway.getAccounts();
  await gateway.adminRequest('PATCH', '/_admin/v1/accounts/fixture', { enabled: true });
  const currentRead = gateway.getAccounts();
  assert.equal(readers.length, 2);
  readers[0]({ enabled: false });
  assert.deepEqual(await oldRead, { enabled: false });
  const joinedRead = gateway.getAccounts();
  assert.equal(readers.length, 2);
  readers[1]({ enabled: true });
  for (const result of [await currentRead, await joinedRead, await gateway.getAccounts()]) assert.deepEqual(result, { enabled: true });
  assert.equal(readers.length, 2);
});
