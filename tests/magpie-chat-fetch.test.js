'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createChatFetch } = require('../plugins/magpie/chat-fetch');
const { poolLogin } = require('../plugins/magpie/pool-identity');

function call(routing, body, route = 'chat/completions') {
  const fetch = createChatFetch(routing, async () => poolLogin());
  return fetch('https://host.invalid/v1/' + route, { method: 'POST', body,
    headers: { 'x-magpie-account-ticket': 'test-ticket' } });
}

test('malformed requests are rejected without booking or dispatch', async () => {
  const released = [];
  const routing = { cancelSelection: id => released.push(id), dispatch: () => assert.fail('unexpected dispatch') };
  assert.equal((await call(routing, '{')).status, 400);
  assert.equal((await call(routing, 'null')).status, 400);
  assert.equal((await call(routing, '{}', 'embeddings')).status, 404);
  assert.deepEqual(released, []);
});

test('quota-only login is refused before reading any chat, generation or edit body', async () => {
  const fetch = createChatFetch({ dispatch: () => assert.fail('unexpected dispatch') }, async () => ({ metadata: { routingId: 'account' } }));
  for (const path of ['chat/completions', 'images/generations', 'images/edits']) {
    let pulls = 0;
    const body = new ReadableStream({ pull(controller) { pulls++; controller.close(); } }, { highWaterMark: 0 });
    const response = await fetch('https://fixture.invalid/v1/' + path, { method: 'POST', body, duplex: 'half' });
    assert.equal(response.status, 403);
    assert.equal((await response.json()).error.code, 'quota_identity_only');
    assert.equal(pulls, 0);
  }
});

test('first upstream refusal reaches the host before SSE with a single dispatch and its delay', async () => {
  let attempts = 0;
  const routing = { cancelSelection: () => {}, dispatch: async () => {
    attempts++;
    throw Object.assign(new Error('upstream rate limit'), { status: 429, code: 'direct_upstream_error',
      retryAfterMs: 65000, upstream429: { httpStatus: 429, rpcStatus:'RESOURCE_EXHAUSTED', details:[] } });
  } };
  const reply = await call(routing, JSON.stringify({ model:'gemini-fixture', stream:true,
    messages:[{role:'user',content:'fixture'}] }));
  assert.equal(reply.status, 429);
  assert.equal(reply.headers.get('retry-after'), '65');
  assert.equal((await reply.json()).error.error_source, 'upstream');
  assert.equal(attempts, 1);
});
