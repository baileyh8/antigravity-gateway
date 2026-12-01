'use strict';
const { directory } = require('./helpers/gateway-environment');
const assert = require('node:assert/strict');
const test = require('node:test');
const { AccountPool } = require('../src/account-pool');
const { KeyStore } = require('../src/key-store');
const keyContext = require('../src/key-context');
const { ModelSettings } = require('../src/model-settings');
const { estimateAnthropicInputTokens } = require('../src/token-estimate');

process.env.ANTIGRAVITY_FAST_MODEL = 'fast-fixture';
process.env.AGY_MULTI_KEY = '1';
process.env.AGY_KEY_PEPPER = 'fixture';
process.env.ANTIGRAVITY_MODEL_ALIASES = JSON.stringify({ 'fixture-alias': 'gpt-image-1' });
const ring = new KeyStore({ configDir: directory, multiKey: true, pepper: 'fixture' });
const limited = ring.create({ name: 'limited', models: ['fixture-chat', 'fixture-alias', 'gpt-image-1'] }).secret;
const imageModel = 'gemini-3.1-flash-image';
const allowed = ring.create({ name: 'images', models: ['fixture-alias', 'gpt-image-1', imageModel] }).secret;
ring.stop();
new ModelSettings({ configDir: directory }).update('fixture-off', { enabled: false });
const { resolveModel, createServer } = require('../antigravity-gateway');

test('check the fast model after discovery and also after discovery failure', async t => {
  const discover = t.mock.method(AccountPool.prototype, 'listModels', async () => { throw new Error('fixture unavailable'); });
  const run = () => keyContext.run({ models: ['fixture-chat'] }, () => resolveModel('fixture-chat', { preferFast: true }));
  await assert.rejects(run(), { code: 'model_not_allowed' });
  discover.mock.mockImplementation(async () => ['fast-fixture']);
  await assert.rejects(run(), { code: 'model_not_allowed' });
  assert.equal(await keyContext.run({ models: ['fixture-chat', 'fast-fixture'] }, () => resolveModel('fixture-chat', { preferFast: true })), 'fast-fixture');
  await assert.rejects(resolveModel('fixture-off'), { code: 'model_disabled' });
});

test('a failed refresh serves the previous catalog and suppresses immediate rediscovery', async t => {
  const { availableModels } = require('../antigravity-gateway');
  let shouldFail = false;
  const list = t.mock.method(AccountPool.prototype, 'listModels', async () => {
    if (shouldFail) throw new Error('fixture discovery failure');
    return ['accepted-model'];
  });
  assert.deepEqual(await availableModels(true), ['accepted-model']);
  shouldFail = true;
  assert.deepEqual(await availableModels(true), ['accepted-model']);
  assert.deepEqual(await availableModels(), ['accepted-model']);
  assert.equal(list.mock.callCount(), 2);
});

test('image defaults, custom aliases and final model are authorized before image dispatch', async t => {
  const sent = [];
  t.mock.method(AccountPool.prototype, 'generateImage', async request => {
    sent.push(request.model);
    return { data: Buffer.from('fixture').toString('base64'), mimeType: 'image/png', accountId: 'fixture' };
  });
  const server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const post = (key, model) => fetch(`http://127.0.0.1:${server.address().port}/v1/images/generations`, {
    method: 'POST', headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: 'fixture', model, response_format: 'b64_json' })
  });
  for (const model of [undefined, 'fixture-alias', 'gpt-image-1', imageModel]) assert.equal((await post(limited, model)).status, 403);
  assert.deepEqual(sent, []);
  for (const model of [undefined, 'fixture-alias', 'gpt-image-1']) assert.equal((await post(allowed, model)).status, 200);
  assert.deepEqual(sent, [imageModel, imageModel, imageModel]);
});

test('inline, linked and uploaded media use the same bounded token estimate, including tool results', () => {
  function count(source) {
    return estimateAnthropicInputTokens({ messages: [{ role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'fixture', content: [{ type: 'image', source }] }
    ] }] });
  }
  const cost = count({ type: 'base64', data: 'A'.repeat(1024 * 1024) });
  assert.ok(cost > 1 && cost < 2048);
  assert.equal(count({ type: 'url', url: 'https://example.invalid/image' }), cost);
  assert.equal(count({ type: 'file', file_id: 'fixture' }), cost);
});
