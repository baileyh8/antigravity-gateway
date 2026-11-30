'use strict';

const { directory } = require('./helpers/gateway-environment');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

process.env.HOME = fs.mkdirSync(path.join(directory, 'home'), { recursive: true });
process.env.XDG_CONFIG_HOME = path.join(directory, 'xdg');
process.env.ANTIGRAVITY_GATEWAY_RUNTIME_DIR = path.join(directory, 'runtime');
process.env.AGY_KEY_PEPPER_FILE = path.join(directory, 'unused-pepper');
process.env.ANTIGRAVITY_GATEWAY_TRANSPORT = 'direct';
delete process.env.ANTIGRAVITY_GATEWAY_API_KEY;
delete process.env.AGY_MULTI_KEY;

const { AccountPool } = require('../src/account-pool');
const { AccountStore } = require('../src/account-store');
const { normalizeResponses, GatewayError } = require('../src/protocol');
const { SessionManager } = require('../src/session-manager');
const account = new AccountStore({ configDir: directory }).save({
  id: 'synthetic-responses-account', accessToken: 'synthetic-fixture-token', projectId: 'synthetic-responses-project'
});
const { createServer } = require('../antigravity-gateway');

const model = 'gemini-3.8-flash-high';
const tools = [
  ...['alpha', 'beta'].map(name => ({ type: 'namespace', name, tools: [
    { type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } }
  ] })),
  { type: 'custom', name: 'format_note', format: { type: 'text' } }
];
const instruction = (role, text, id) => ({ type: 'message', role,
  content: [{ type: 'input_text', text }], ...(id ? { id } : {}) });
const system = instruction('system', 'Use the synthetic records.');
const developer = instruction('developer', 'Return results in the requested order.');
const summary = { type: 'compaction', summary: 'Synthetic summary of the earlier work.' };
const first = { instructions: 'Old top-level instructions.', input: [system, developer,
  { role: 'user', content: 'Look up two records and format the note.' }] };
const nextInstructions = 'New top-level instructions.';
const rawNote = '  synthetic note\n\n';
const receipt = (id, kind = 'function') => ({ type: kind === 'custom' ? 'custom_tool_call_output' : 'function_call_output',
  call_id: `call-${id}`, output: id === 'C' ? rawNote : `result ${id}` });
const ordered = [receipt('B'), receipt('A'), receipt('C', 'custom')];
const parts = input => input.messages.flatMap(message => message.parts || []);
const receiptIds = input => parts(input).filter(part => part.type === 'tool_result').map(part => part.id);

async function fixture(t) {
  const observed = [];
  t.mock.method(AccountPool.prototype, 'send', async function (input) {
    assert.deepEqual(this.store.list().map(item => item.id), [account.id]);
    observed.push(input);
    if (input.messages.at(-1)?.text === first.input.at(-1).content) {
      return { text: '', usage: {}, toolCalls: input.tools.filter(tool => tools.some(item =>
        item.type === 'namespace' ? item.name === tool.namespace : item.name === tool.name)).map((tool, index) => ({
        id: `call-${'ABC'[index]}`, name: tool.name, arguments: tool.kind === 'custom' ? { input: rawNote } : {}
      })) };
    }
    if (input.messages.at(-1)?.text === 'Simulate a provider failure.') {
      throw new GatewayError('Synthetic provider failure.', { code: 'synthetic_failure', status: 502 });
    }
    return { text: 'fixture response', toolCalls: [], usage: {} };
  });
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  async function post(body, status = 200, headers = {}) {
    const start = observed.length;
    const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/responses`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-session-id': 'fixture-session',
        authorization: 'Bearer synthetic-client', ...headers }, body: JSON.stringify({ model, tools, ...body })
    });
    const data = await response.json();
    assert.equal(response.status, status, JSON.stringify(data));
    if (status === 400) assert.equal(observed.length, start, 'client error dispatched to the provider');
    return data;
  }
  return { observed, post };
}

test('Responses validates a whole receipt batch against its referenced branch before dispatch', async t => {
  const { observed, post } = await fixture(t);
  const parent = await post(first);
  assert.deepEqual(parent.output.map(item => [item.call_id, item.namespace, item.name, item.input]), [
    ['call-A', 'alpha', 'lookup', undefined], ['call-B', 'beta', 'lookup', undefined], ['call-C', undefined, 'format_note', rawNote]
  ]);
  const resume = (id, input) => ({ previous_response_id: id, instructions: nextInstructions, input });
  const invalid = [
    [[receipt('B'), receipt('unknown')], 'tool_result_not_pending'],
    [[receipt('B'), receipt('B')], 'duplicate_tool_result'],
    [[receipt('B'), receipt('A', 'custom')], 'tool_result_type_mismatch'],
    [[receipt('B'), receipt('C')], 'tool_result_type_mismatch'],
    [[receipt('B'), { ...receipt('A'), type: 'computer_call_output' }], 'tool_result_type_mismatch'],
    [[receipt('B'), { type: 'function_call_output', output: 'missing id' }], 'invalid_tool_result'],
    [[receipt('B'), { ...receipt('A'), call_id: 123 }], 'invalid_tool_result'],
    [[receipt('B'), { role: 'user', content: [receipt('unknown')] }], 'tool_result_not_pending']
  ];
  for (const [input, code] of invalid) {
    assert.equal((await post(resume(parent.id, input), 400)).error.code, code);
  }
  for (const headers of [{ 'x-session-id': 'another-session' }, { authorization: 'Bearer another-key' }]) {
    assert.equal((await post(resume(parent.id, ordered), 400, headers)).error.code, 'previous_response_not_found');
  }
  const unstored = await post({ ...first, store: false });
  assert.equal(unstored.store, false);
  assert.equal((await post(resume(unstored.id, ordered), 400)).error.code, 'previous_response_not_found');

  const oneBatch = resume(parent.id, [system, developer, summary, ...ordered]);
  const [one, retry] = await Promise.all([post(oneBatch), post(oneBatch)]);
  assert.notEqual(one.id, retry.id);
  for (const input of observed.slice(-2)) {
    assert.deepEqual(receiptIds(input), ['call-B', 'call-A', 'call-C']);
    assert.deepEqual(parts(input).filter(part => part.type === 'tool_result').map(part => part.content),
      ['result B', 'result A', rawNote]);
  }
  assert.equal((await post(resume(one.id, [receipt('B')]), 400)).error.code, 'tool_result_not_pending');

  const partial = await post(resume(parent.id, [receipt('B')]));
  assert.deepEqual(receiptIds(observed.at(-1)), ['call-B']);
  assert.equal((await post(resume(partial.id, [receipt('A'), receipt('B')]), 400)).error.code, 'tool_result_not_pending');
  await post(resume(partial.id, [receipt('A'), { role: 'user', content: 'Simulate a provider failure.' }]), 502);
  const finished = await post(resume(partial.id, [receipt('A'), receipt('C', 'custom')]));
  assert.deepEqual(receiptIds(observed.at(-1)), ['call-B', 'call-A', 'call-C']);
  assert.equal((await post(resume(finished.id, [receipt('C', 'custom')]), 400)).error.code, 'tool_result_not_pending');

  const foreignCall = { ...parent.output[0], call_id: 'call-client-only' };
  const clientHistory = await post({ input: [{ role: 'user', content: 'Explicit history.' }, foreignCall] });
  assert.equal((await post(resume(clientHistory.id, [receipt('client-only')]), 400)).error.code, 'tool_result_not_pending');
  await post({ input: [...parent.output, ...ordered] });
  assert.deepEqual(receiptIds(observed.at(-1)), ['call-B', 'call-A', 'call-C']);
});

test('Responses rebuilds a cached branch from the exact calls returned in the same session', async t => {
  const { observed, post } = await fixture(t);
  const parent = await post(first);
  const history = (calls, outputs = [ordered[0]]) => ({ input: [first.input.at(-1), ...calls, ...outputs] });
  const rebuilt = await post(history(parent.output));
  assert.deepEqual(receiptIds(observed.at(-1)), ['call-B']);
  const resume = (id, input) => ({ previous_response_id: id, input });
  await post(resume(rebuilt.id, ordered.slice(1)));
  assert.deepEqual(receiptIds(observed.at(-1)), ['call-B', 'call-A', 'call-C']);
  assert.equal((await post(resume(rebuilt.id, [receipt('B')]), 400)).error.code, 'tool_result_not_pending');
  assert.equal((await post(resume(rebuilt.id, [receipt('C')]), 400)).error.code, 'tool_result_type_mismatch');
  await post(resume(parent.id, ordered));
  assert.deepEqual(receiptIds(observed.at(-1)), ['call-B', 'call-A', 'call-C']);

  const expectIneligible = async (body, headers = {}) => {
    const branch = await post(body, 200, headers);
    assert.equal((await post(resume(branch.id, [receipt('A')]), 400, headers)).error.code, 'tool_result_not_pending');
  };
  const [a, b, c] = parent.output;
  for (const headers of [{ 'x-session-id': 'rebuilt-other-session' }, { authorization: 'Bearer rebuilt-other-key' },
    { 'x-client-id': 'rebuilt-other-client' }, { 'x-thread-id': 'rebuilt-child-thread' }]) {
    await expectIneligible(history(parent.output), headers);
  }
  for (const altered of [{ ...a, id: 'fc_unissued' }, { ...a, namespace: 'beta' }, { ...a, arguments: '{"changed":true}' },
    { ...a, type: 'custom_tool_call', input: 'forged kind' }]) {
    await expectIneligible(history([altered, b, c]));
  }
  await expectIneligible(history([a, b, c, a]));
  await expectIneligible(history(parent.output, [receipt('B'), receipt('A'), a]));
  const privateSource = await post({ ...first, store: false });
  await expectIneligible(history(privateSource.output));
  const anonymousSource = await post(first, 200, { 'x-session-id': '' });
  await expectIneligible(history(anonymousSource.output), { 'x-session-id': '' });
});

test('Rebuilding from issued Responses calls does not extend their cache lifetime', t => {
  let now = 100_000;
  t.mock.method(Date, 'now', () => now);
  const manager = new SessionManager({ ttlMs: 60_000 });
  const req = { headers: { 'x-session-id': 'expiry-test' } };
  const input = [{ type: 'function_call', id: 'fc_issued', call_id: 'call-A', name: 'lookup', arguments: '{}' }];
  const messages = normalizeResponses({ input }).messages;
  manager.bindResponse('resp_source', req, { messages }, {}, input);
  now += 59_000;
  assert.deepEqual(manager.recoverResponseToolCalls(req, { input }, messages), [['call-A', 'function']]);
  now += 1_001;
  assert.deepEqual(manager.recoverResponseToolCalls(req, { input }, messages), []);
  assert.equal(manager.hasResponse('resp_source'), false);
});

test('Responses removes a replayed instruction prefix while preserving new instruction sources and order', async t => {
  const { observed, post } = await fixture(t);
  const parent = await post(first);
  const input = [system, developer, instruction('developer', 'A new policy.'), summary, ...ordered];
  const child = await post({ previous_response_id: parent.id, instructions: nextInstructions, input });
  const current = observed.at(-1);
  assert.equal(current.system, [nextInstructions, system.content[0].text, developer.content[0].text, 'A new policy.'].join('\n\n'));
  assert.deepEqual(current.instructionMessages.map(item => [item.role, item.text]), [
    ['system', system.content[0].text], ['developer', developer.content[0].text], ['developer', 'A new policy.']
  ]);
  const summaryMessage = current.messages.find(message => message.text.includes(summary.summary));
  assert.equal(summaryMessage.role, 'user');
  assert.equal(summaryMessage.text, `<CONTEXT_SUMMARY>\n${summary.summary}\n</CONTEXT_SUMMARY>`);
  await post({ previous_response_id: child.id, input: input.slice(0, 3) });
  assert.deepEqual(observed.at(-1).instructionMessages, current.instructionMessages);

  const developerText = developer.content[0].text;
  const withIds = await post({ input: [instruction('system', 'System rule', 'msg-system'),
    instruction('developer', developerText, 'msg-developer'), { role: 'user', content: 'Earlier work.' }] });
  const identified = instruction('developer', developerText, 'msg-developer');
  await post({ previous_response_id: withIds.id, input: [identified, { role: 'user', content: 'More work.' }] });
  assert.equal(observed.at(-1).system, `System rule\n\n${developerText}`);
  const changed = [instruction('system', developerText, 'msg-system-new'),
    instruction('developer', developerText, 'msg-developer-new'), instruction('developer', 'Edited rule.', 'msg-developer')];
  await post({ previous_response_id: withIds.id, input: [summary, ...changed, identified] });
  assert.deepEqual(observed.at(-1).instructionMessages.slice(2).map(item => [item.role, item.text]),
    [...changed, identified].map(item => [item.role, item.content[0].text]));

  await post({ previous_response_id: withIds.id, input: [identified, instruction('system', 'System rule', 'msg-system')] });
  assert.deepEqual(observed.at(-1).instructionMessages.map(item => item.role), ['system', 'developer', 'developer', 'system']);
  await post({ previous_response_id: parent.id, input: [developer, system] });
  assert.deepEqual(observed.at(-1).instructionMessages.map(item => item.role), ['system', 'developer', 'developer', 'system']);
  const scoped = await post({ input: [{ role: 'user', content: 'Earlier work.' }, developer] });
  await post({ previous_response_id: scoped.id, input: [developer] });
  assert.equal(observed.at(-1).instructionMessages.length, 2);
  await post({ previous_response_id: parent.id, instructions: developerText, input: [system, developer] });
  assert.equal(observed.at(-1).system, [developerText, system.content[0].text, developerText].join('\n\n'));
  await post({ instructions: developerText, input: [developer, developer] });
  assert.equal(observed.at(-1).system, [developerText, developerText, developerText].join('\n\n'));
  assert.equal((await post({ previous_response_id: parent.id, input: [{ type: 'compaction', encrypted_content: 'opaque' }] }, 400))
    .error.code, 'unsupported_encrypted_compaction');
});

test('Responses retains legacy receipt and instruction cache compatibility', () => {
  const earlier = normalizeResponses({ input: [...ordered.slice(0, 1)] });
  const previous = { instructionMessages: [{ role: 'developer', text: developer.content[0].text }], messages: [
    { role: 'assistant', parts: [
      { type: 'tool_call', id: 'call-B', name: 'beta.lookup' },
      { type: 'tool_call', id: 'call-C', name: 'format_note', kind: 'custom' }
    ] }, ...earlier.messages, { role: 'assistant', text: 'Partial.' }
  ] };
  const snapshot = structuredClone(previous);
  const continued = normalizeResponses({ input: [developer, receipt('C', 'custom')] }, previous);
  assert.deepEqual(receiptIds(continued), ['call-B', 'call-C']);
  assert.deepEqual(continued.instructionMessages, previous.instructionMessages);
  assert.throws(() => normalizeResponses({ input: [receipt('B')] }, previous), { code: 'tool_result_not_pending' });
  assert.throws(() => normalizeResponses({ input: 'Continue.' }, { system: 'Missing provenance', messages: [] }),
    { code: 'response_history_unavailable' });
  assert.deepEqual(previous, snapshot);
});

test('Responses preserves a partial instruction when the same ID exists across summary scopes', async t => {
  const { observed, post } = await fixture(t);
  const initialSystem = instruction('system', system.content[0].text, 'msg-ambiguous-system');
  const initialDeveloper = instruction('developer', developer.content[0].text, 'msg-ambiguous-developer');
  const root = await post({ input: [initialSystem, initialDeveloper, { role: 'user', content: 'Initial work.' }] });
  const scoped = await post({ previous_response_id: root.id, input: [summary, initialDeveloper] });
  const project = input => input.instructionMessages.map(({ role, text, id }) => [role, text, id]);
  const expected = [initialSystem, initialDeveloper, initialDeveloper].map(item => [item.role, item.content[0].text, item.id]);
  assert.deepEqual(project(observed.at(-1)), expected);
  await post({ previous_response_id: scoped.id, input: [initialDeveloper, { role: 'user', content: 'Further work.' }] });
  assert.deepEqual(project(observed.at(-1)), [...expected, expected.at(-1)]);
  await post({ previous_response_id: scoped.id, input: [initialSystem, initialDeveloper] });
  assert.deepEqual(project(observed.at(-1)), expected, 'ordered full prefix still establishes provenance');
});
