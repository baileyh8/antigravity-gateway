'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Fastify = require('fastify');
const { registerAccountRoutes } = require('../src/routes/accounts');

test('account deletion requires the full email, ID or legacy masked confirmation', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const deleted = [];
  const account = { id: 'demo-account', email: 'alice.full@example.com', emailMasked: 'a***l@example.com' };
  registerAccountRoutes(app, {
    requireAdmin: () => ({ username: 'test-admin' }),
    fail: (reply, status, code, message) => reply.code(status).send({ ok: false, error: { code, message } }),
    gatewayFail: (_, error) => { throw error; },
    gateway: {
      adminGet: async () => ({ items: [account] }),
      adminRequest: async (method, path) => { deleted.push([method, path]); return { deleted: true }; }
    },
    notes: { remove: () => {} },
    auditWrite: () => {}
  });
  for (const confirm of ['', 'alice', 'another@example.com']) {
    const response = await app.inject({ method: 'DELETE', url: '/admin/api/accounts/demo-account', payload: { confirm } });
    assert.equal(response.statusCode, 400);
    assert.equal(response.json().error.code, 'confirm_mismatch');
  }
  assert.equal(deleted.length, 0);
  for (const confirm of [' alice.full@example.com ', account.id, account.emailMasked]) {
    const response = await app.inject({ method: 'DELETE', url: '/admin/api/accounts/demo-account', payload: { confirm } });
    assert.equal(response.statusCode, 200);
  }
  assert.equal(deleted.length, 3);
});

test('account edit sends a combined settings update before storing the manager note', async t => {
  const app = Fastify();
  t.after(() => app.close());
  const calls = [];
  let rejectGateway = false, rejectNote = false;
  const fail = (reply, status, code, message) => reply.code(status).send({ ok: false, error: { code, message } });
  registerAccountRoutes(app, {
    requireAdmin: () => ({ username: 'test' }), fail,
    auditWrite: () => {},
    gatewayFail: (reply, error) => fail(reply, error.status, error.code, error.message),
    gateway: { adminRequest: async (method, path, body) => {
      calls.push({ method, path, body });
      if (rejectGateway) throw Object.assign(new Error('busy'), { status: 409, code: 'proxy_busy' });
      return { account: { id: 'demo' } };
    } },
    notes: { set(id, value) {
      calls.push({ id, value });
      if (rejectNote) throw new Error('fixture read only');
    } }
  });
  const payload = { enabled: false, weight: 5, proxyId: 'exit', note: 'fixture', provider: 'cloudcode' };
  const submit = () => app.inject({ method: 'PATCH', url: '/admin/api/accounts/demo', payload });
  let response = await submit();
  assert.equal(response.statusCode, 200);
  assert.deepEqual(calls, [
    { method: 'PATCH', path: '/_admin/v1/accounts/demo/settings', body: { enabled: false, weight: 5, proxyId: 'exit', provider: 'cloudcode' } },
    { id: 'demo', value: 'fixture' }
  ]);
  calls.length = 0;
  rejectGateway = true;
  response = await submit();
  assert.equal(response.statusCode, 409);
  assert.equal(calls.length, 1);
  rejectGateway = false;
  rejectNote = true;
  response = await submit();
  assert.equal(response.statusCode, 503);
  assert.equal(response.json().error.code, 'account_note_save_failed');
  assert.match(response.json().error.message, /调度设置已保存，备注保存失败/);
});
