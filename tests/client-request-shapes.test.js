'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { join } = require('node:path');
const { diagnoseClientRequest, detectProtocol } = require('../src/client-compat-diagnose');
const { normalizeChat, normalizeAnthropic, normalizeResponses, finalizeModelResult } = require('../src/protocol');
const { prepareAntigravityTools } = require('../src/antigravity-tool-contract');

const user = { role: 'user', content: 'fixture' };
const fn = { name: 'lookup', description: 'Lookup a ticket', parameters: { type: 'object', properties: { ticket: { type: 'integer' } } } };
const relayHeaders = { 'user-agent': 'fixture-relay', 'x-claude-code-session-id': 'fixture-id', 'anthropic-version': 'fixture' };

test('离线诊断按协议结构选择，转发请求头不决定协议', () => {
  for (const headers of [{}, relayHeaders]) {
    assert.equal(detectProtocol({ messages: [user], tools: [{ type: 'function', function: fn }] }, headers), 'chat');
    assert.equal(detectProtocol({ input: [user], tools: [{ type: 'function', ...fn }] }, headers), 'responses');
    assert.equal(detectProtocol({ system: 'fixture', messages: [user] }, headers), 'anthropic');
    assert.equal(detectProtocol({ messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: 'ok' }] }] }, headers), 'anthropic');
    const plain = diagnoseClientRequest({ headers, body: { messages: [user] } });
    assert.equal(plain.protocol, 'chat');
    assert.equal(plain.protocolSource, 'fallback');
    const viaRelay = diagnoseClientRequest({ headers, path: '/v1/messages?beta=true', body: { messages: [user] } });
    assert.equal(viaRelay.protocol, 'anthropic');
    assert.equal(viaRelay.protocolSource, 'endpoint');
  }
  const mixed = { messages: [user], input: [user] };
  assert.throws(() => detectProtocol(mixed, {}), { code: 'ambiguous_protocol' });
  assert.equal(detectProtocol(mixed, {}, 'responses'), 'responses');
  assert.throws(() => detectProtocol(mixed, {}, 'future'), { code: 'invalid_protocol' });
});

test('原始 JSON 的 CLI 显式协议选项能覆盖歧义', () => {
  const result = execFileSync(process.execPath, [join(__dirname, '..', 'antigravity-gateway.js'), '--diagnose-request', '-', '--protocol', 'anthropic'], {
    input: JSON.stringify({ messages: [user] }), encoding: 'utf8'
  });
  const report = JSON.parse(result);
  assert.equal(report.protocol, 'anthropic');
  assert.equal(report.protocolSource, 'explicit');
});

test('未知客户端的等价工具布局往返同一业务参数，冲突字段在入口拒绝', () => {
  const layouts = [{ type: 'function', function: fn }, { type: 'function', ...fn }, { function: fn }, { ...fn, function: structuredClone(fn) }];
  const expected = normalizeChat({ messages: [user], tools: [layouts[0]] });
  for (const t of layouts) {
    const normalized = normalizeChat({ messages: [user], tools: [t], client_build: 'fixture' });
    assert.deepEqual(normalized, expected);
    const adapter = prepareAntigravityTools(normalized);
    const call = { id: 'fixture-id', name: 'lookup', arguments: { ticket: 0, toolSummary: 'business', nested: { agent: 'do not filter' } }, thoughtSignature: 'fixture-sig' };
    assert.deepEqual(adapter.toClient(adapter.toProvider(call)), call);
  }
  for (const t of [{ ...fn, function: { ...fn, name: 'other' } }, { ...fn, input_schema: { type: 'number' } }, { ...fn, function: [] }]) {
    assert.throws(() => normalizeChat({ messages: [user], tools: [t] }), { status: 400, code: 'invalid_tool_declaration' });
  }
});

test('三协议投影相同文本别名，保留顺序；冲突文本返回明确 400', () => {
  for (const normalize of [normalizeChat, normalizeAnthropic, normalizeResponses]) {
    const key = normalize === normalizeResponses ? 'input' : 'messages';
    const message = { role: 'user', content: [{ type: 'text', text: 'first' }, { type: 'text', content: ' second ' }] };
    const normalized = normalize({ [key]: [message] });
    assert.deepEqual(normalized.messages[0].parts.map(p => p.text), ['first', ' second ']);
    message.content[1].text = 'other';
    assert.throws(() => normalize({ [key]: [message] }), { code: 'invalid_content_block', status: 400 });
  }
});

test('通用生成参数投影只读已支持的字段，保留零值和停止序列', () => {
  for (const normalize of [normalizeAnthropic, normalizeChat, normalizeResponses]) {
    const payload = { max_tokens: 2048, temperature: null, stop: 'done', generationConfig: {
      maxOutputTokens: '2048', topP: '0.75', temperature: 0, top_k: 3, stopSequences: ['done'],
      relay_build: 'fixture', cachedContent: 'private-relay-marker' } };
    const original = structuredClone(payload);
    assert.deepEqual(normalize(payload).generationConfig, { maxOutputTokens: 2048, topP: 0.75, topK: 3, temperature: 0, stopSequences: ['done'] });
    assert.deepEqual(payload, original);
    assert.equal(normalize({ temperature: null, generation_config: { extension: true } }).generationConfig, null);
    for (const override of [{ max_output_tokens: 77 }, { top_p: false }, { top_p: ' ' }, { stop_sequences: ['other'] }, { generationConfig: [] }]) {
      assert.throws(() => normalize({ ...payload, ...override }), { status: 400, code: 'invalid_generation_config' });
    }
  }
});

test('中继发来 Chat 串行工具约束时，保留该约束直到交付', () => {
  const payload = { messages: [user], tools: [{ type: 'function', function: fn }], parallel_tool_calls: false };
  const chat = normalizeChat(payload);
  assert.equal(chat.parallelToolCalls, false);
  const call = { name: fn.name, args: { ticket: 1 } };
  assert.throws(() => finalizeModelResult(chat, { toolCalls: [{ id: 'a', ...call }, { id: 'b', ...call }] }),
    { status: 502, code: 'invalid_tool_choice' });
  assert.throws(() => normalizeChat({ ...payload, parallel_tool_calls: 'false' }), { code: 'invalid_request_error', status: 400 });
});

test('Messages 保留中继文本回执和有同名字段的业务对象', () => {
  const object = { type: 'text', result: { toolSummary: 'business' } };
  const n = normalizeAnthropic({ messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'fixture',
    content: [{ type: 'text', content: 'receipt alias' }, object] }] }] });
  assert.equal(n.messages[0].parts[0].content, 'receipt alias\n' + JSON.stringify(object));
});
