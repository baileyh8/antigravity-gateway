'use strict';

const { directory } = require('./helpers/gateway-environment');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const test = require('node:test');

const info = 'type.googleapis.com/google.rpc.ErrorInfo';
const providerMessage = 'PRIVATE_PROVIDER_MESSAGE';
const secondsHint = '75';
const dateHint = 'Sun, 01 Jan 2040 00:00:00 GMT';
const models = Object.fromEntries(
  ['retry', 'sparse', 'invalid', 'embedded', 'race', 'rotate', 'capacity', 'generic'].map(name => [name, 'gemini-fixture-' + name])
);
const evidence = (reason, hint, { httpStatus = 429, rpcCode = 429, rpcStatus = 'RESOURCE_EXHAUSTED' } = {}) => ({
  upstream_http_status: httpStatus,
  ...(rpcCode ? { upstream_code: rpcCode } : {}),
  ...(rpcStatus ? { upstream_status: rpcStatus } : {}),
  ...(reason ? { upstream_reason: reason } : {}),
  ...(hint != null ? { upstream_retry_after: hint } : {})
});

function safeFields(error) {
  return Object.fromEntries(Object.entries(error).filter(([key]) =>
    key === 'error_source' || key === 'local_cooldown_seconds' || key === 'first_upstream_429' || key.startsWith('upstream_')));
}

function listen(server, t) {
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve('http://127.0.0.1:' + server.address().port));
  });
}

function send(res, status, body, hint) {
  res.writeHead(status, { 'content-type': 'application/json', ...(hint != null ? { 'Retry-After': hint } : {}),
    'x-private-upstream': 'PRIVATE_HEADER' });
  res.end(JSON.stringify(body));
}

function rpc(code, status, reason) {
  return { error: { code, status, message: providerMessage,
    ...(reason ? { details: [{ '@type': info, reason, metadata: { project: 'PRIVATE_METADATA' } }] } : {})
  } };
}

test('direct 429 carries scoped evidence across the real HTTP, pool and generation paths', { timeout: 20_000 }, async t => {
  const calls = [];
  const allCalls = [];
  let startRace;
  const bothStarted = new Promise(resolve => { startRace = resolve; });
  let releaseSecond;
  const secondReleased = new Promise(resolve => { releaseSecond = resolve; });
  const base = await listen(http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
    const account = req.headers.authorization === 'Bearer fixture-upstream-A' ? 'A' : 'B';
    allCalls.push(req.url);
    if (req.url.includes('fetchAvailableModels')) {
      const supported = account === 'A' ? Object.values(models).filter(model => model !== models.generic) : [models.rotate, models.generic];
      return send(res, 200, { models: Object.fromEntries(supported.map(model => [model, { quotaInfo: { remainingFraction: 1 } }])) });
    }
    if (req.url.includes('retrieveUserQuotaSummary')) return send(res, 200, {});
    if (!req.url.includes('streamGenerateContent')) return send(res, 404, {});
    const { model } = body;
    const count = calls.filter(call => call.model === model).length + 1;
    calls.push({ model, account });
    if (req.url.startsWith('/first/')) return send(res, 429, rpc(429, 'RESOURCE_EXHAUSTED', 'RATE_LIMIT_EXCEEDED'), '0');
    if (req.url.startsWith('/second/')) return send(res, 429, rpc(429, 'RESOURCE_EXHAUSTED', 'QUOTA_EXHAUSTED'), secondsHint);
    if (model === models.retry) {
      const reason = count === 1 ? 'RATE_LIMIT_EXCEEDED' : 'QUOTA_EXHAUSTED';
      return send(res, 429, rpc(429, 'RESOURCE_EXHAUSTED', reason), count === 1 ? '0.002' : secondsHint);
    }
    if (model === models.sparse) {
      const value = rpc(8, 'RESOURCE_EXHAUSTED');
      value.error.reason = 'RATE_LIMIT_EXCEEDED';
      return send(res, 429, value);
    }
    if (model === models.invalid) {
      const value = rpc('PRIVATE_CODE', 'PRIVATE_STATUS', 'PRIVATE_REASON');
      value.error.details.push({ '@type': 'type.googleapis.com/google.rpc.QuotaFailure', reason: 'RATE_LIMIT_EXCEEDED' });
      return send(res, 429, value, 'Wed, 01 Jan 2030 00:00:00 GMT');
    }
    if (model === models.embedded) return send(res, 200, { response: rpc(8, 'RESOURCE_EXHAUSTED') }, dateHint);
    if (model === models.race) {
      const first = JSON.stringify(body.request.contents).includes('first overlapping request');
      if (count === 2) startRace();
      await (first ? bothStarted : secondReleased);
      return send(res, 429, rpc(429, 'RESOURCE_EXHAUSTED', first ? 'RATE_LIMIT_EXCEEDED' : 'CAPACITY_EXHAUSTED'), secondsHint);
    }
    if (model === models.rotate) {
      return send(res, 429, rpc(429, 'RESOURCE_EXHAUSTED', count === 1 ? 'RATE_LIMIT_EXCEEDED' : 'QUOTA_EXHAUSTED'),
        count === 1 ? secondsHint : '90');
    }
    if (model === models.capacity) return send(res, 503, { error: { code: 503, status: 'UNAVAILABLE',
      details: [{ '@type': info, reason: 'MODEL_CAPACITY_EXHAUSTED' }] } }, '2');
    if (model === models.generic) return send(res, 503, { error: { status: 'UNAVAILABLE', message: 'fixture temporarily unavailable' } });
    return send(res, 404, {});
  }), t);

  const authFile = path.join(directory, 'empty-auth.json');
  fs.writeFileSync(authFile, '{}');
  Object.assign(process.env, {
    HOME: directory, XDG_CONFIG_HOME: directory, AGY_MULTI_KEY: '1', AGY_KEY_PEPPER: 'fixture-key-pepper',
    ANTIGRAVITY_GATEWAY_RUNTIME_DIR: path.join(directory, 'runtime'),
    ANTIGRAVITY_CLI_PATH: path.join(directory, 'unused-cli'), ANTIGRAVITY_AUTH_FILE: authFile,
    ANTIGRAVITY_LOCAL_AUTH_FILE: authFile, ANTIGRAVITY_GATEWAY_TRANSPORT: 'direct', ANTIGRAVITY_GATEWAY_DEBUG: '1',
    ANTIGRAVITY_DIRECT_BASE_URL: base,
    ANTIGRAVITY_DIRECT_RETRY_BASE_MS: '100', ANTIGRAVITY_DIRECT_MAX_RETRIES: '1'
  });
  delete process.env.ANTIGRAVITY_GATEWAY_API_KEY;
  const { AccountStore } = require('../src/account-store');
  const { KeyStore } = require('../src/key-store');
  const { RequestLog } = require('../src/request-log');
  const accounts = new AccountStore({ configDir: directory });
  for (const account of ['A', 'B']) accounts.save({
    email: `fixture-${account}@example.invalid`, accessToken: 'fixture-upstream-' + account,
    projectId: 'fixture-project-' + account, expiresAt: new Date(Date.now() + 3_600_000).toISOString()
  });
  const keys = new KeyStore({ configDir: directory, multiKey: true, pepper: process.env.AGY_KEY_PEPPER });
  const owner = keys.create({ name: 'fixture-owner' }).secret;
  const other = keys.create({ name: 'fixture-other' }).secret;
  keys.stop();

  const messages = [];
  const consoleError = console.error;
  t.mock.method(console, 'error', (...args) => { messages.push(args.join(' ')); consoleError(...args); });
  let requestLog;
  const record = RequestLog.prototype.record;
  t.mock.method(RequestLog.prototype, 'record', function (entry) {
    requestLog = this;
    return record.call(this, entry);
  });
  const target = await listen(require('../antigravity-gateway').createServer(), t);
  t.after(async () => { await requestLog?.stop(); });

  const responseBody = (model, input = 'fixture request') => ({ model, input, stream: true });
  const chatBody = model => ({ model, messages: [{ role: 'user', content: 'fixture request' }], stream: true });
  async function post(body, { route = 'responses', key = owner, retryId, session = 'fixture-session' } = {}) {
    const response = await fetch(`${target}/v1/${route}`, {
      method: 'POST', body: JSON.stringify(body),
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key, 'x-session-id': session,
        ...(retryId ? { 'x-agy-retry-id': retryId } : {}) }
    });
    const text = await response.text();
    const sse = response.headers.get('content-type').includes('text/event-stream');
    const events = sse ? text.split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6))) : [];
    const error = sse ? events.map(event => event.error || event.response?.error).find(Boolean) : JSON.parse(text).error;
    assert.doesNotMatch(text, /PRIVATE_/);
    assert.equal(response.headers.get('x-private-upstream'), null);
    return { response, text, events, error };
  }
  async function rows(model) {
    await requestLog.flush();
    return requestLog.query({ model, size: 50 }).items;
  }
  function local(reply, first) {
    assert.equal(reply.response.status, 429);
    assert.equal(reply.error.code, 'account_pool_unavailable');
    assert.equal(reply.error.error_source, 'gateway');
    assert.equal(reply.error.local_cooldown_seconds, Number(reply.response.headers.get('retry-after')));
    assert.ok(reply.error.local_cooldown_seconds > 0);
    assert.deepEqual(safeFields(reply.error), { error_source: 'gateway', local_cooldown_seconds: reply.error.local_cooldown_seconds,
      ...(first ? { first_upstream_429: first } : {}) });
  }

  await t.test('Chat keeps its SSE error frame and distinct first and last upstream evidence', async () => {
    const body = chatBody(models.retry);
    const route = 'chat/completions';
    const reply = await post(body, { route });
    assert.equal(reply.response.status, 200);
    assert.equal(reply.response.headers.get('retry-after'), null);
    assert.equal(reply.events.at(-1).type, 'error');
    assert.equal(reply.error.code, 'resource_exhausted');
    const first = evidence('RATE_LIMIT_EXCEEDED', '0.002');
    assert.deepEqual(safeFields(reply.error), {
      error_source: 'upstream', ...evidence('QUOTA_EXHAUSTED', secondsHint), first_upstream_429: first, local_cooldown_seconds: 75
    });
    const retryId = reply.error.retry_id;
    assert.match(retryId, /^[0-9a-f-]{36}$/);
    const start = allCalls.length;
    local(await post(body, { route, retryId }), first);
    local(await post(body, { route }));
    local(await post(body, { route, retryId, key: other }));
    local(await post(body, { route, retryId, session: 'another-session' }));
    local(await post({ ...body, messages: [{ role: 'user', content: 'different request' }] }, { route, retryId }));
    local(await post(responseBody(models.retry), { retryId }));
    local(await post(body, { route, retryId: 'f0000000-0000-4000-8000-000000000000' }));
    assert.deepEqual(allCalls.slice(start), [], 'cooldown replies made no upstream calls');
    const log = await rows(models.retry);
    assert.equal(log.length, 8);
    const initial = log.find(row => row.upstream429Count === 2);
    assert.equal(initial.status, 429);
    assert.equal(initial.upstreamGenerationAttempts, 2);
    assert.deepEqual(initial.rateLimit, safeFields(reply.error));
    assert.equal(initial.upstream429.details[0].reason, 'RATE_LIMIT_EXCEEDED');
    const cooldown = log.find(row => row.rateLimit.error_source === 'gateway' && row.rateLimit.first_upstream_429);
    assert.deepEqual(cooldown.rateLimit.first_upstream_429, first);
    assert.equal(cooldown.upstream429Count, 0);
    assert.equal(cooldown.upstreamGenerationAttempts, 0);
    assert.equal(cooldown.upstream429, undefined);
    assert.equal(log.filter(row => row.upstreamGenerationAttempts === 0 && !row.rateLimit.first_upstream_429).length, 6);
    assert.doesNotMatch(JSON.stringify(log), /PRIVATE_/);
    assert.ok(!JSON.stringify(log).includes(retryId));
  });

  await t.test('Responses keeps HTTP 429 JSON and distinguishes default cooldown from upstream header', async () => {
    const body = responseBody(models.sparse);
    const reply = await post(body);
    assert.equal(reply.response.status, 429);
    assert.match(reply.response.headers.get('content-type'), /application\/json/);
    assert.equal(reply.response.headers.get('retry-after'), '60');
    assert.equal(reply.error.resets_in_seconds, 60);
    const first = evidence(undefined, undefined, { rpcCode: 8 });
    assert.deepEqual(safeFields(reply.error), { error_source: 'upstream', ...first, first_upstream_429: first, local_cooldown_seconds: 60 });
    const start = allCalls.length;
    local(await post(body, { retryId: reply.error.retry_id }), first);
    assert.deepEqual(allCalls.slice(start), []);
    const log = await rows(models.sparse);
    assert.deepEqual(log.find(row => row.upstream429Count === 1).rateLimit, safeFields(reply.error));
    assert.equal(log.find(row => row.upstream429Count === 0).upstreamGenerationAttempts, 0);
  });

  await t.test('same-account endpoint fallback keeps the first upstream refusal', async () => {
    const { DirectAntigravityProvider } = require('../src/direct-provider');
    const { normalizeResponses } = require('../src/protocol');
    const { clientError } = require('../src/client-error');
    const provider = new DirectAntigravityProvider({ fetchImpl: fetch, localAuth: null, accessToken: 'fixture-upstream-A',
      projectId: 'fixture-upstream-project', maxRetries: 0 });
    provider.baseUrls = () => [base + '/first', base + '/second'];
    const start = allCalls.length;
    await assert.rejects(provider.send(normalizeResponses({ input: 'fixture' }), 'gemini-fixture-fallback'), error => {
      assert.equal(error.status, 429);
      assert.deepEqual(safeFields(clientError(error)), {
        error_source: 'upstream', ...evidence('QUOTA_EXHAUSTED', secondsHint),
        first_upstream_429: evidence('RATE_LIMIT_EXCEEDED', '0')
      });
      return true;
    });
    assert.deepEqual(allCalls.slice(start), ['/first/v1internal:streamGenerateContent?alt=sse', '/second/v1internal:streamGenerateContent?alt=sse']);
  });

  await t.test('a malformed date and unrecognized identifiers are omitted; a valid date survives an embedded 429', async () => {
    const invalid = await post(responseBody(models.invalid));
    const minimal = evidence(undefined, undefined, { rpcCode: null, rpcStatus: null });
    assert.deepEqual(safeFields(invalid.error), {
      error_source: 'upstream', ...minimal, first_upstream_429: minimal,
      local_cooldown_seconds: invalid.error.resets_in_seconds
    });
    assert.equal(invalid.response.status, 429);
    const embedded = await post(responseBody(models.embedded));
    assert.equal(embedded.response.status, 200);
    assert.equal(embedded.events.at(-1).type, 'response.failed');
    const first = evidence(undefined, dateHint, { httpStatus: 200, rpcCode: 8 });
    assert.deepEqual(safeFields(embedded.error), {
      error_source: 'upstream', ...first, first_upstream_429: first,
      local_cooldown_seconds: embedded.error.resets_in_seconds
    });
    assert.deepEqual((await rows(models.embedded))[0].rateLimit, safeFields(embedded.error));
    const start = allCalls.length;
    local(await post(responseBody(models.invalid), { retryId: embedded.error.retry_id }));
    assert.deepEqual(allCalls.slice(start), []);
  });

  await t.test('concurrent requests on the same account and model keep independent first errors', async () => {
    const firstBody = responseBody(models.race, 'first overlapping request');
    const secondBody = responseBody(models.race, 'second overlapping request');
    const firstResponse = post(firstBody, { session: 'fixture-race-a' });
    const secondResponse = post(secondBody, { session: 'fixture-race-b' });
    const first = await firstResponse.finally(releaseSecond);
    const second = await secondResponse;
    const firstEvidence = evidence('RATE_LIMIT_EXCEEDED', secondsHint);
    const secondEvidence = evidence('CAPACITY_EXHAUSTED', secondsHint);
    assert.deepEqual(first.error.first_upstream_429, firstEvidence);
    assert.deepEqual(second.error.first_upstream_429, secondEvidence);
    const start = allCalls.length;
    local(await post(firstBody, { session: 'fixture-race-a', retryId: first.error.retry_id }));
    local(await post(secondBody, { session: 'fixture-race-b', retryId: second.error.retry_id }), secondEvidence);
    assert.deepEqual(allCalls.slice(start), []);
    assert.equal(calls.filter(call => call.model === models.race).length, 2);
  });

  await t.test('account rotation preserves request diagnostics without claiming another account owns current cooldown', async () => {
    const body = responseBody(models.rotate);
    const reply = await post(body);
    const rotated = calls.filter(call => call.model === models.rotate);
    assert.equal(rotated.length, 2);
    assert.notEqual(rotated[0].account, rotated[1].account);
    const current = evidence('QUOTA_EXHAUSTED', '90');
    assert.deepEqual(safeFields(reply.error), {
      error_source: 'upstream', ...current, first_upstream_429: current, local_cooldown_seconds: 75
    });
    assert.equal(reply.response.headers.get('retry-after'), '90');
    const start = allCalls.length;
    local(await post(body, { retryId: reply.error.retry_id }));
    assert.deepEqual(allCalls.slice(start), []);
    const initial = (await rows(models.rotate)).find(row => row.upstream429Count === 2);
    assert.equal(initial.upstreamGenerationAttempts, 2);
    assert.equal(initial.upstream429.details[0].reason, 'RATE_LIMIT_EXCEEDED');
    assert.deepEqual(initial.rateLimit, safeFields(reply.error));
  });

  await t.test('capacity and generic 503 retain existing behavior, including later local cooldown', async () => {
    const capacity = await post(responseBody(models.capacity));
    assert.equal(capacity.response.status, 503);
    assert.equal(capacity.error.code, 'model_capacity_exhausted');
    assert.equal(capacity.error.upstream_reason, 'MODEL_CAPACITY_EXHAUSTED');
    assert.equal(capacity.response.headers.get('retry-after'), '2');
    assert.ok(!('error_source' in capacity.error));
    assert.equal(calls.filter(call => call.model === models.capacity).length, 1);
    const body = responseBody(models.generic);
    const generic = await post(body);
    assert.equal(generic.response.status, 503);
    assert.equal(generic.error.code, 'direct_upstream_error');
    assert.equal(generic.response.headers.get('retry-after'), null);
    assert.doesNotMatch(JSON.stringify(generic.error), /first_upstream_429|retry_id/);
    const start = allCalls.length;
    local(await post(body));
    assert.deepEqual(allCalls.slice(start), []);
    assert.equal(calls.filter(call => call.model === models.generic).length, 2);
  });

  assert.doesNotMatch(messages.join('\n'), /PRIVATE_PROVIDER_MESSAGE|PRIVATE_METADATA|PRIVATE_REASON|PRIVATE_HEADER/);
});
