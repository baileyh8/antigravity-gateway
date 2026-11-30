'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createChatFetch } = require('../plugins/magpie/chat-fetch');

function call(routing, body, route = 'chat/completions') {
  const fetch = createChatFetch(routing, () => assert.fail('unexpected credential lookup'));
  return fetch('https://host.invalid/v1/' + route, { method: 'POST', body,
    headers: { 'x-magpie-account-ticket': 'test-ticket' } });
}

test('malformed Chat requests and unsupported paths release the booking before upstream dispatch', async () => {
  const released = [];
  const routing = { cancelSelection: id => released.push(id), dispatch: () => assert.fail('unexpected dispatch') };
  assert.equal((await call(routing, '{')).status, 400);
  assert.equal((await call(routing, 'null')).status, 400);
  assert.equal((await call(routing, '{}', 'embeddings')).status, 404);
  assert.deepEqual(released, Array(3).fill('test-ticket'));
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
