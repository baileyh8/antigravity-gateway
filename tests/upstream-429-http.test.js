'use strict';

const { directory } = require('./helpers/gateway-environment');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const test = require('node:test');
const { setTimeout: wait } = require('node:timers/promises');

const info = 'type.googleapis.com/google.rpc.ErrorInfo';
const providerMessage = 'PRIVATE_PROVIDER_MESSAGE';
const secondsHint = '75';
const dateHint = 'Sun, 01 Jan 2040 00:00:00 GMT';
const models = Object.fromEntries(
  ['retry', 'sparse', 'invalid', 'wrong-date', 'embedded', 'code8-chat', 'code8-responses',
    'race', 'rotate', 'structure', 'ambiguous-chat', 'ambiguous-responses', 'capacity', 'capacity-chat', 'capacity-messages', 'generic', 'generic-chat'].map(name => [name, 'gemini-fixture-' + name])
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

function send(res, status, body, hint, stream = false) {
  res.writeHead(status, { 'content-type': stream ? 'text/event-stream' : 'application/json', ...(hint != null ? { 'Retry-After': hint } : {}),
    'x-private-upstream': 'PRIVATE_HEADER' });
  res.end(stream ? `data: ${JSON.stringify(body)}\n\n` : JSON.stringify(body));
}

function rpc(code, status, reason) {
  return { error: { code, status, message: providerMessage,
    ...(reason ? { details: [{ '@type': info, reason, metadata: { project: 'PRIVATE_METADATA' } }] } : {})
  } };
}

test('direct 429 carries scoped evidence across the real HTTP, pool and generation paths', { timeout: 20_000 }, async t => {
  const calls = [];
  const allCalls = [];
  const mixedCallTimes = [];
  let startFirst;
  const firstStarted = new Promise(resolve => { startFirst = resolve; });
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
      const supported = account === 'A' ? Object.values(models).filter(model => model !== models.generic) : [models.rotate, models.generic, models['ambiguous-chat'], models['ambiguous-responses']];
      return send(res, 200, { models: Object.fromEntries(supported.map(model => [model, { quotaInfo: { remainingFraction: 1 } }])) });
    }
    if (req.url.includes('retrieveUserQuotaSummary')) return send(res, 200, {});
    if (!req.url.includes('streamGenerateContent')) return send(res, 404, {});
    const { model } = body;
    const count = calls.filter(call => call.model === model).length + 1;
    calls.push({ model, account, request: body.request });
    if (model === models.structure) {
      const receipt = body.request.contents.flatMap(item => item.parts).find(part => part.functionResponse);
      const decl = body.request.tools?.flatMap(tool => tool.functionDeclarations)
        .find(tool => tool.name.includes('fixture_lookup'));
      const args = decl?.parameters?.properties?.argumentsJson
        ? { argumentsJson: '{}', toolSummary: 'Fixture lookup' } : { toolSummary: 'Fixture lookup' };
      const part = decl && !receipt
        ? { functionCall: { id: 'call-structure', name: decl.name, args }, thoughtSignature: 'fixture-call-signature' }
        : { text: 'fixture success' };
      return send(res, 200, { candidates: [{ content: { parts: [part] }, finishReason: 'STOP' }] });
    }
    if (model === models['ambiguous-responses'] && count === 1) {
      return send(res, 429, rpc(429, 'RESOURCE_EXHAUSTED', 'PRIVATE_UNKNOWN_CATEGORY'), '75');
    }
    if (model === models['ambiguous-chat'] && count === 1) {
      res.writeHead(429, { 'content-type': 'text/plain' });
      return res.end('PRIVATE_PROVIDER_MESSAGE: prompt is too long');
    }
    if ([models['ambiguous-chat'], models['ambiguous-responses']].includes(model)) {
      return send(res, 200, { candidates: [{ content: { parts: [{ text: 'fixture success' }] }, finishReason: 'STOP' }] });
    }
    if (model === 'gemini-fixture-mixed-refusal') {
      mixedCallTimes.push(performance.now());
      if (req.url.startsWith('/first/')) {
        const first = rpc(429, 'RESOURCE_EXHAUSTED', 'RATE_LIMIT_EXCEEDED');
        first.error.details.push({ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '0.125s' });
        return send(res, 429, { response: first });
      }
      return send(res, 429, rpc(429, 'RESOURCE_EXHAUSTED', 'PRIVATE_UNKNOWN_CATEGORY'), '0');
    }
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
    if (model === models['wrong-date']) {
      const date = new Date(Date.now() + 90_000).toUTCString();
      return send(res, 429, rpc(8, 'RESOURCE_EXHAUSTED'), (date.startsWith('Mon') ? 'Tue' : 'Mon') + date.slice(3));
    }
    if (model === models.embedded) return send(res, 200, { response: rpc(8, 'RESOURCE_EXHAUSTED') }, dateHint, true);
    if (model === models['code8-chat'] || model === models['code8-responses']) {
      return send(res, 200, rpc(8, undefined, 'QUOTA_EXHAUSTED'), model === models['code8-chat'] ? '0' : undefined, true);
    }
    if (model === models.race) {
      const first = count === 1;
      if (first) startFirst();
      if (count === 2) startRace();
      await (first ? bothStarted : secondReleased);
      return send(res, 429, rpc(429, 'RESOURCE_EXHAUSTED', first ? 'RATE_LIMIT_EXCEEDED' : 'CONCURRENT_REQUESTS_EXCEEDED'), secondsHint);
    }
    if (model === models.rotate) {
      return send(res, 429, rpc(429, 'RESOURCE_EXHAUSTED', count === 1 ? 'RATE_LIMIT_EXCEEDED' : 'QUOTA_EXHAUSTED'),
        count === 1 ? secondsHint : '90');
    }
    if ([models.capacity, models['capacity-chat'], models['capacity-messages']].includes(model)) {
      return send(res, 503, rpc(503, 'UNAVAILABLE', 'MODEL_CAPACITY_EXHAUSTED'), '2');
    }
    if (model === models.generic || model === models['generic-chat']) return send(res, 503, rpc(503, 'UNAVAILABLE'));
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
  async function post(body, { route = 'responses', key = owner, retryId, earlyStream = false, session = 'fixture-session', label = 'local-fixture' } = {}) {
    const response = await fetch(`${target}/v1/${route}`, {
      method: 'POST', body: JSON.stringify(body),
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key, 'x-session-id': session, 'x-client-id': label,
        ...(earlyStream ? { 'x-agy-defer-stream-start': '0' } : {}),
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
  async function rows(model, expectedCount) {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (requestLog) {
        await requestLog.writing;
        await requestLog.flush();
        const persisted = requestLog.query({ model, size: 50 }).items.filter(row => row.model === model);
        if (persisted.length === expectedCount) return persisted;
      }
      await wait(10);
    }
    assert.fail(`Expected ${expectedCount} persisted request rows for ${model}`);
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
    const reply = await post(body, { route, earlyStream: true });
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
    const log = await rows(models.retry, 8);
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

  await t.test('generic RPC exhaustion keeps first evidence without inventing an account cooldown', async () => {
    const body = responseBody(models.sparse);
    const reply = await post(body);
    assert.equal(reply.response.status, 429);
    assert.match(reply.response.headers.get('content-type'), /application\/json/);
    assert.equal(reply.response.headers.get('retry-after'), null);
    const first = evidence(undefined, undefined, { rpcCode: 8 });
    assert.deepEqual(safeFields(reply.error), { error_source: 'upstream', ...first, first_upstream_429: first });
    assert.equal(reply.error.retry_id, undefined);
    const [log] = await rows(models.sparse, 1);
    assert.deepEqual(log.rateLimit, safeFields(reply.error));
    assert.equal(log.upstreamGenerationAttempts, 1);
  });

  for (const [name, route, bodyFor] of [
    ['ambiguous-chat', 'chat/completions', chatBody],
    ['ambiguous-responses', 'responses', responseBody]
  ]) {
    await t.test(`${route} stops the first ambiguous 429 with two available accounts and allows later success`, async () => {
      const model = models[name];
      const body = bodyFor(model);
      const hdr = route === 'responses' ? '75' : undefined;
      const fields = route === 'responses' ? evidence(undefined, hdr) : evidence(undefined, hdr, { rpcCode: null, rpcStatus: null });
      const reply = await post(body, { route });
      assert.equal(reply.response.status, 429);
      assert.equal(reply.error.status, 429);
      assert.equal(reply.response.headers.get('retry-after'), hdr ?? null);
      assert.deepEqual(safeFields(reply.error), { error_source: 'upstream', ...fields, first_upstream_429: fields });
      assert.equal(reply.error.retry_id, undefined);
      assert.equal(calls.filter(call => call.model === model).length, 1);
      const next = await post(body, { route });
      assert.equal(next.error, undefined);
      assert.match(next.text, /fixture success/);
      const first = (await rows(model, 2)).find(row => row.status === 429);
      assert.equal(first.upstreamGenerationAttempts, 1);
      assert.equal(first.upstream429Count, 1);
    });
  }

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

  await t.test('waits for a confirmed 429 then stops on an unattributed 429 without replacing the first refusal', async () => {
    const { DirectAntigravityProvider } = require('../src/direct-provider');
    const { normalizeResponses } = require('../src/protocol');
    const { clientError } = require('../src/client-error');
    const provider = new DirectAntigravityProvider({ fetchImpl: fetch, localAuth: null, accessToken: 'fixture-upstream-A',
      projectId: 'fixture-upstream-project', maxRetries: 1 });
    provider.baseUrls = () => [base + '/first', base + '/second', base + '/unused'];
    const start = allCalls.length;
    await assert.rejects(provider.send(normalizeResponses({ input: 'fixture' }), 'gemini-fixture-mixed-refusal'), error => {
      assert.equal(error.accountRateLimit, false);
      assert.deepEqual(safeFields(clientError(error)), {
        error_source: 'upstream', ...evidence(undefined, '0'),
        first_upstream_429: evidence('RATE_LIMIT_EXCEEDED')
      });
      return true;
    });
    assert.deepEqual(allCalls.slice(start), ['/first/v1internal:streamGenerateContent?alt=sse', '/second/v1internal:streamGenerateContent?alt=sse']);
    assert.ok(mixedCallTimes[1] - mixedCallTimes[0] >= 120);
  });

  await t.test('a malformed date and unrecognized identifiers are omitted; a valid date survives an embedded 429', async () => {
    const invalid = await post(responseBody(models.invalid));
    const minimal = evidence(undefined, undefined, { rpcCode: null, rpcStatus: null });
    assert.deepEqual(safeFields(invalid.error), {
      error_source: 'upstream', ...minimal, first_upstream_429: minimal
    });
    assert.equal(invalid.response.status, 429);
    const embedded = await post(responseBody(models.embedded));
    assert.equal(embedded.response.status, 200);
    assert.equal(embedded.events.at(-1).type, 'response.failed');
    const first = evidence(undefined, dateHint, { httpStatus: 200, rpcCode: 8 });
    assert.deepEqual(safeFields(embedded.error), {
      error_source: 'upstream', ...first, first_upstream_429: first
    });
    assert.deepEqual((await rows(models.embedded, 1))[0].rateLimit, safeFields(embedded.error));
    assert.ok(embedded.error.resets_in_seconds > 60);
    assert.equal(embedded.error.retry_id, undefined);
  });

  await t.test('malformed HTTP weekday cannot invent retry or account timing', async () => {
    const model = models['wrong-date'];
    const body = responseBody(model);
    const reply = await post(body);
    assert.equal(reply.response.status, 429);
    assert.equal(reply.response.headers.get('retry-after'), null);
    assert.equal(reply.error.local_cooldown_seconds, undefined);
    assert.equal(reply.error.resets_in_seconds, undefined);
    assert.equal(reply.error.upstream_retry_after, undefined);
    assert.equal(reply.error.first_upstream_429.upstream_retry_after, undefined);
    const [log] = await rows(model, 1);
    assert.equal(log.upstream429.retryAfter, null);
    assert.equal(log.upstreamFailures[0].retryAfter, null);
    assert.equal(log.upstreamGenerationAttempts, 1);
    assert.equal(calls.filter(call => call.model === model).length, 1);
  });

  for (const [name, route, framing, hint] of [
    ['code8-chat', 'chat/completions', 'error', '0'],
    ['code8-responses', 'responses', 'response.failed', undefined]
  ]) {
    await t.test(`${route} keeps the HTTP 200 SSE frame and projects a numeric RPC 8`, async () => {
      const model = models[name];
      const reply = await post(route === 'responses' ? responseBody(model) : chatBody(model), { route });
      assert.equal(reply.response.status, 200);
      assert.equal(reply.response.headers.get('retry-after'), null);
      assert.equal(reply.events.at(-1).type, framing);
      assert.equal(reply.error.code, 'resource_exhausted');
      assert.equal(reply.error.status, 429);
      const first = evidence('QUOTA_EXHAUSTED', hint, { httpStatus: 200, rpcCode: 8, rpcStatus: null });
      assert.deepEqual(safeFields(reply.error), {
        error_source: 'upstream', ...first, first_upstream_429: first, local_cooldown_seconds: 60
      });
      const [log] = await rows(model, 1);
      assert.equal(log.status, 429);
      assert.equal(log.upstream429Count, 1);
      assert.equal(log.upstreamGenerationAttempts, 1);
      assert.equal(log.upstream429.httpStatus, 200);
      assert.equal(log.upstream429.rpcCode, 8);
      assert.equal(log.upstream429.rpcStatus, null);
      assert.deepEqual(log.rateLimit, safeFields(reply.error));
      assert.equal(calls.filter(call => call.model === model).length, 1);
    });
  }

  await t.test('concurrent requests with identical bodies keep independent first errors', async () => {
    const body = responseBody(models.race);
    const firstResponse = post(body, { session: 'fixture-race-a' });
    await firstStarted;
    const secondResponse = post(body, { session: 'fixture-race-b' });
    const first = await firstResponse.finally(releaseSecond);
    const second = await secondResponse;
    const firstEvidence = evidence('RATE_LIMIT_EXCEEDED', secondsHint);
    const secondEvidence = evidence('CONCURRENT_REQUESTS_EXCEEDED', secondsHint);
    assert.deepEqual(first.error.first_upstream_429, firstEvidence);
    assert.deepEqual(second.error.first_upstream_429, secondEvidence);
    const start = allCalls.length;
    local(await post(body, { session: 'fixture-race-a', retryId: first.error.retry_id }));
    local(await post(body, { session: 'fixture-race-a', retryId: second.error.retry_id }));
    local(await post(body, { session: 'fixture-race-b' }));
    local(await post(body, { session: 'fixture-race-b', retryId: second.error.retry_id }), secondEvidence);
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
    const initial = (await rows(models.rotate, 2)).find(row => row.upstream429Count === 2);
    assert.equal(initial.upstreamGenerationAttempts, 2);
    assert.equal(initial.upstream429.details[0].reason, 'RATE_LIMIT_EXCEEDED');
    assert.deepEqual(initial.rateLimit, safeFields(reply.error));
  });

  await t.test('protocol routes preserve instruction order and tool receipts independently of client labels', async () => {
    const model = models.structure;
    const tool = { name: 'fixture_lookup', description: 'Look up the fixture.', parameters: { type: 'object', properties: {} } };
    const system = { role: 'system', content: 'SYS_FIXTURE  keep this spacing.' };
    const developer = { role: 'developer', content: 'DEV_FIXTURE  retain tool association.' };
    const user = { role: 'user', content: 'Run the fixture.' };
    const route = 'chat/completions';
    const fixtureRequests = () => calls.filter(call => call.model === model).map(call => call.request);
    const systemText = request => request.systemInstruction.parts.map(part => part.text).join('\n');
    const assertInstructions = (request, topLevel = '') => {
      const text = systemText(request);
      assert.equal(text.split(system.content).length, 2);
      assert.equal(text.split(developer.content).length, 2);
      assert.ok(text.indexOf(system.content) < text.indexOf(developer.content));
      if (topLevel) assert.ok(text.startsWith(topLevel + '\n\n'));
    };
    const assertReceipt = request => {
      const parts = request.contents.flatMap(item => item.parts);
      const call = parts.find(part => part.functionCall);
      const receipt = parts.find(part => part.functionResponse);
      assert.equal(call.functionCall.id, 'call-structure');
      assert.equal(call.thoughtSignature, 'fixture-call-signature');
      assert.equal(receipt.functionResponse.id, 'call-structure');
      assert.match(JSON.stringify(receipt.functionResponse), /fixture receipt/);
    };

    const chat = { model, messages: [system, developer, user], tools: [{ type: 'function', function: tool }] };
    const a = await post(chat, { route, label: 'fixture-alpha' });
    const b = await post(chat, { route, label: 'fixture-beta' });
    assert.equal(a.response.status, 200);
    assert.equal(b.response.status, 200);
    const first = fixtureRequests();
    assert.deepEqual(first[0].systemInstruction, first[1].systemInstruction);
    assert.deepEqual(first[0].contents, first[1].contents);
    assertInstructions(first[0]);
    const assistant = JSON.parse(a.text).choices[0].message;
    const chatNext = await post({ ...chat, messages: [...chat.messages, assistant,
      { role: 'tool', tool_call_id: assistant.tool_calls[0].id, content: 'fixture receipt' }] }, { route, label: 'fixture-alpha' });
    assert.equal(chatNext.response.status, 200);
    assert.match(chatNext.text, /fixture success/);
    const chatWire = fixtureRequests().at(-1);
    assertInstructions(chatWire);
    assertReceipt(chatWire);

    const instructions = 'TOP_FIXTURE_FIRST';
    const responseInput = [system, developer, user];
    const responseTools = [{ type: 'function', ...tool }];
    const firstResponse = await post({ model, input: responseInput, instructions, tools: responseTools }, { label: 'fixture-alpha' });
    assert.equal(firstResponse.response.status, 200);
    assertInstructions(fixtureRequests().at(-1), instructions);
    const parent = JSON.parse(firstResponse.text);
    const callId = parent.output.find(item => item.type === 'function_call').call_id;
    const nextInstructions = 'TOP_FIXTURE_NEXT';
    const next = await post({ model, previous_response_id: parent.id, instructions: nextInstructions, tools: responseTools,
      input: [system, developer, { type: 'function_call_output', call_id: callId, output: 'fixture receipt' }] }, { label: 'fixture-alpha' });
    assert.equal(next.response.status, 200);
    assert.match(next.text, /fixture success/);
    const responseWire = fixtureRequests().at(-1);
    assertInstructions(responseWire, nextInstructions);
    assert.ok(!systemText(responseWire).includes(instructions));
    assertReceipt(responseWire);

    const systemParts = [{ type: 'text', text: system.content, cache_control: { type: 'ephemeral' } }];
    const anthropic = { model, system: systemParts, messages: [developer, user],
      tools: [{ name: tool.name, description: tool.description, input_schema: tool.parameters }] };
    const firstMessage = await post(anthropic, { route: 'messages', label: 'fixture-unknown' });
    assert.equal(firstMessage.response.status, 200, firstMessage.text);
    const content = JSON.parse(firstMessage.text).content;
    assert.equal(content.find(part => part.type === 'tool_use').name, tool.name);
    const continued = await post({ ...anthropic, messages: [...anthropic.messages,
      { role: 'assistant', content }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call-structure', content: 'fixture receipt' }] }] },
    { route: 'messages', label: 'fixture-unknown' });
    assert.equal(continued.response.status, 200, continued.text);
    assert.match(continued.text, /fixture success/);
    assertInstructions(fixtureRequests().at(-1));
    assertReceipt(fixtureRequests().at(-1));

    const unknown = {
      model, messages: [system, { role: 'user', content: [{ type: 'text', content: 'FIRST_SEGMENT' }, { type: 'text', text: 'SECOND_SEGMENT' }] }],
      tools: [{ type: 'function', ...tool }], generationConfig: { maxOutputTokens: '2048', temperature: 0,
        topP: 0.75, top_k: 4, stopSequences: ['FIXTURE_STOP'], relay_note: 'OMIT_FIXTURE_METADATA' },
      client_info: { build: 'OMIT_FIXTURE_METADATA' }
    };
    const unknownResponse = await post(unknown, { route, label: 'fixture-unknown' });
    assert.equal(unknownResponse.response.status, 200, unknownResponse.text);
    const unknownWire = fixtureRequests().at(-1);
    for (const [key, value] of Object.entries({ maxOutputTokens: 2048, temperature: 0, topP: 0.75, topK: 4, stopSequences: ['FIXTURE_STOP'] })) {
      assert.deepEqual(unknownWire.generationConfig[key], value);
    }
    const wireText = JSON.stringify(unknownWire.contents);
    assert.match(wireText, /FIRST_SEGMENT.*SECOND_SEGMENT/);
    assert.doesNotMatch(JSON.stringify(unknownWire), /OMIT_FIXTURE_METADATA/);

    const { normalizeChat, normalizeResponses } = require('../src/protocol');
    const expected = [system, developer].map(({ role, content }) => ({ role, text: content }));
    assert.deepEqual(normalizeChat(chat).instructionMessages, expected);
    assert.deepEqual(normalizeResponses({ input: responseInput }).instructionMessages, expected);
  });

  await t.test('unknown and conflicting input shapes get a 400 before generation or cooldown', async () => {
    const model = models.structure;
    const start = allCalls.length;
    for (const [route, payload, code] of [
      ['messages', { system: [{ type: 'tool_use', id: 'fixture', name: 'test', input: {} }] }, 'unsupported_instruction_content'],
      ['messages', { messages: [{ role: 'developer', content: [{ type: 'image', source: {} }] }] }, 'unsupported_instruction_content'],
      ['messages', { messages: [{ role: 'future', content: 'test' }] }, 'invalid_message_role'],
      ['messages', { messages: [{ role: 'user', content: [{ type: 'tool_result', content: 'test' }] }] }, 'invalid_tool_result'],
      ['messages', { messages: [{ role: 'user', content: [{ type: 'tool_use', name: 'test', id: 'id', input: {} }] }] }, 'invalid_tool_calls'],
      ['responses', { input: 'fixture', tools: {} }, 'invalid_tool_declaration'],
      ['chat/completions', { messages: [{ role: 'user', content: 'fixture' }], tools: [{ name: 'a', function: { name: 'b' } }] }, 'invalid_tool_declaration'],
      ['chat/completions', { messages: [{ role: 'user', content: 'fixture' }], temperature: 0, generationConfig: { temperature: 1 } }, 'invalid_generation_config'],
      ['chat/completions', { messages: {} }, 'invalid_request_error'],
      ['chat/completions', { messages: [{ role: 'unknown', content: 'fixture' }] }, 'invalid_message_role'],
      ['chat/completions', { messages: [{ role: 'system', content: [{ type: 'image_url', image_url: 'https://example.invalid/image' }] }] }, 'unsupported_instruction_content'],
      ['chat/completions', { messages: [{ role: 'tool', content: 'fixture' }] }, 'invalid_tool_result'],
      ['responses', { instructions: { text: 'fixture' }, input: 'fixture' }, 'invalid_request_error'],
      ['responses', { input: [{ role: 'developer', content: [{ type: 'input_text', text: 'one', content: 'two' }] }] }, 'unsupported_instruction_content'],
      ['responses', { input: [{ type: 'function_call', role: 'developer', call_id: 'fixture' }] }, 'unsupported_instruction_content'],
      ['responses', { input: [{ type: 'future_item', value: 'fixture' }] }, 'unsupported_input_item'],
      ['responses', { input: [{ type: 'message', role: 'unknown', content: 'fixture' }] }, 'invalid_message_role'],
      ['responses', { input: [{ type: 'input_image', role: 'user', image_url: 'https://example.invalid/fixture.png' }] }, 'invalid_message_role']
    ]) {
      const reply = await post({ model, ...payload }, { route, label: 'fixture-alpha' });
      assert.equal(reply.response.status, 400, reply.text);
      assert.equal(reply.error.code, code);
    }
    assert.deepEqual(allCalls.slice(start), []);
    const next = await post({ model, input: 'Continue the fixture.' });
    assert.equal(next.response.status, 200);
    assert.match(next.text, /fixture success/);
  });

  await t.test('capacity and generic 503 retain existing behavior, including later local cooldown', async () => {
    const capacity = await post(responseBody(models.capacity));
    assert.equal(capacity.response.status, 503);
    assert.equal(capacity.error.code, 'model_capacity_exhausted');
    assert.equal(capacity.error.upstream_reason, 'MODEL_CAPACITY_EXHAUSTED');
    assert.equal(capacity.response.headers.get('retry-after'), '2');
    assert.ok(!('error_source' in capacity.error));
    assert.equal(calls.filter(call => call.model === models.capacity).length, 1);
    const route = 'chat/completions';
    const messageCapacity = await post({ ...chatBody(models['capacity-messages']), max_tokens: 32 }, { route: 'messages' });
    assert.equal(messageCapacity.response.status, 503);
    assert.equal(messageCapacity.response.headers.get('retry-after'), '2');
    const chatCapacity = await post(chatBody(models['capacity-chat']), { route });
    assert.equal(chatCapacity.response.status, 503);
    assert.equal(chatCapacity.response.headers.get('retry-after'), '2');
    assert.equal(chatCapacity.events.length, 0);
    assert.equal(chatCapacity.error.code, 'model_capacity_exhausted');
    assert.equal(chatCapacity.error.upstream_reason, 'MODEL_CAPACITY_EXHAUSTED');
    assert.equal(chatCapacity.error.resets_in_seconds, 2);
    assert.equal(calls.filter(call => call.model === models['capacity-chat']).length, 1);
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
    const chatGeneric = await post(chatBody(models['generic-chat']), { route });
    assert.equal(chatGeneric.response.status, 503);
    assert.equal(chatGeneric.response.headers.get('retry-after'), null);
    assert.equal(chatGeneric.events.length, 0);
    assert.equal(chatGeneric.error.code, 'direct_upstream_error');
    assert.equal(chatGeneric.error.resets_in_seconds, undefined);
    assert.equal(calls.filter(call => call.model === models['generic-chat']).length, 2);
    const diagnostics = await Promise.all([rows(models.capacity, 1), rows(models.generic, 2),
      rows(models['capacity-chat'], 1), rows(models['generic-chat'], 1)]);
    assert.doesNotMatch(JSON.stringify(diagnostics), /PRIVATE_/);
  });

  assert.doesNotMatch(messages.join('\n'), /PRIVATE_PROVIDER_MESSAGE|PRIVATE_METADATA|PRIVATE_REASON|PRIVATE_HEADER/);
});
