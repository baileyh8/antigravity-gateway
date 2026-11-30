'use strict';

const fs = require('node:fs');
const { GatewayError, normalizeAnthropic, normalizeChat, normalizeResponses } = require('./protocol');
const { capturedNativeClient } = require('./agy-client-profile');
const { sanitizeClientIdentity } = require('./client-identity');
const { capturedInstructionProfile } = require('./client-instruction-profile');
const { semanticEnvelopeMode, semanticEnvelopeMatches } = require('./client-instruction-envelope');
const { classifyTool, explainToolDecline } = require('./agy-tool-semantics');
const { prepareToolAdapter } = require('./agy-tool-adapter');
const { buildDirectRequest } = require('./direct-provider');

function normalizeHeaders(headers) {
  const out = {};
  if (!headers || typeof headers !== 'object') return out;
  for (const [k, v] of Object.entries(headers)) out[String(k).toLowerCase()] = v;
  return out;
}

const ENDPOINT_PROTOCOLS = new Map([
  ['/v1/messages', 'anthropic'], ['/v1/responses', 'responses'],
  ['/backend-api/codex/responses', 'responses'], ['/v1/chat/completions', 'chat']
]);

function protocolSelection(body, explicit, endpoint) {
  if (explicit) {
    const protocol = String(explicit).trim().toLowerCase();
    if (!['anthropic', 'responses', 'chat'].includes(protocol)) {
      throw new GatewayError('诊断协议须为 anthropic、responses 或 chat。', { code: 'invalid_protocol', status: 400 });
    }
    return { protocol, source: 'explicit' };
  }
  if (typeof endpoint === 'string' && URL.canParse(endpoint, 'http://localhost')) {
    const path = new URL(endpoint, 'http://localhost').pathname.replace(/\/$/, '');
    const protocol = ENDPOINT_PROTOCOLS.get(path);
    if (protocol) return { protocol, source: 'endpoint' };
  }
  const tools = Array.isArray(body?.tools) ? body.tools : [];
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const responses = body?.input !== undefined || body?.instructions !== undefined || body?.previous_response_id !== undefined;
  const anthropic = body?.system !== undefined || tools.some(t => t?.input_schema !== undefined)
    || messages.some(m => Array.isArray(m?.content) && m.content.some(p => ['tool_use', 'tool_result', 'thinking', 'redacted_thinking'].includes(p?.type)));
  const chat = tools.some(t => t?.function !== undefined)
    || messages.some(m => m?.tool_calls !== undefined || m?.role === 'tool');
  if ((responses && body?.messages !== undefined) || (!responses && chat && anthropic)) {
    throw new GatewayError('样本带有多个协议的结构，请按原请求端点指定 --protocol。', { code: 'ambiguous_protocol', status: 400 });
  }
  if (responses) return { protocol: 'responses', source: 'body' };
  if (anthropic) return { protocol: 'anthropic', source: 'body' };
  if (chat) return { protocol: 'chat', source: 'body' };
  return { protocol: 'chat', source: 'fallback' };
}

function detectProtocol(body, _headers, explicit = '') {
  return protocolSelection(body, explicit).protocol;
}

function diagnoseClientRequest(input = {}, options = {}) {
  const envelope = input && typeof input === 'object' && input.body && typeof input.body === 'object'
    ? input
    : { body: input, headers: {} };
  const headers = normalizeHeaders(envelope.headers);
  const body = envelope.body || {};
  const selection = protocolSelection(body, options.protocol || envelope.protocol, envelope.path || envelope.url);
  const protocol = selection.protocol;
  const model = String(options.model || envelope.model || body.model || 'gemini-4-neon-high');
  const req = { headers };

  const normalized = protocol === 'anthropic'
    ? normalizeAnthropic(body)
    : protocol === 'responses'
      ? normalizeResponses(body)
      : normalizeChat(body);

  const nativeClientProfile = capturedNativeClient(req, normalized);
  const identity = sanitizeClientIdentity(normalized, { clientProfile: nativeClientProfile, model });
  const instructionProfile = capturedInstructionProfile(identity.normalized) || identity.metadata.profile;
  const legacyAdapter = prepareToolAdapter(identity.normalized, { clientProfile: nativeClientProfile });

  const native = {
    clientProfile: nativeClientProfile,
    identityClientProfile: nativeClientProfile
  };
  const wire = buildDirectRequest(normalized, model, 'diagnose-project', 'diagnose-session', '', null, native);

  const toolRecords = new Map((native.toolAdapter?.records || []).map(record => [record.clientName, record]));
  const toolViews = { direct: 0, json: 0, native: 0, service: 0, legacy: 0 };
  const tools = (normalized.tools || []).filter(t => !t.internal).map((tool) => {
    const record = toolRecords.get(tool.name);
    const views = Array.isArray(record?.views) ? record.views.map(v => ({ name: v.wireName || v.name || '', mode: v.mode || '' })) : [];
    for (const v of views) {
      if (v.mode === 'mcp-direct') toolViews.direct++;
      else if (v.mode === 'mcp-json') toolViews.json++;
      else if (v.mode === 'native') toolViews.native++;
      else if (v.mode === 'native-service') toolViews.service++;
      else if (v.mode === 'mcp-legacy') toolViews.legacy++;
    }
    const classified = classifyTool(tool);
    return {
      clientName: tool.name,
      kind: tool.kind || 'function',
      views,
      semantic: classified
        ? { matched: true, family: classified.familyName, nativeName: classified.family.native, nameKnown: classified.nameKnown, parameterCount: classified.parameterCount }
        : { matched: false, declineReason: explainToolDecline(tool) }
    };
  });

  const generation = wire?.request?.generationConfig || {};
  return {
    protocol,
    protocolSource: selection.source,
    model,
    headersSeen: {
      userAgent: String(headers['user-agent'] || ''),
      originator: String(headers.originator || ''),
      hasClaudeSessionId: Boolean(String(headers['x-claude-code-session-id'] || '').trim())
    },
    detection: {
      nativeClientProfile: nativeClientProfile || null,
      identityClient: identity.metadata.profile?.client || instructionProfile?.client || null,
      templateVersion: identity.metadata.profile?.templateVersion || instructionProfile?.templateVersion || null,
      frameworkVersion: identity.metadata.frameworkVersion || null,
      identityRules: identity.metadata.rules || [],
      editedInstructionBlocks: identity.metadata.editedInstructionBlocks || []
    },
    instructionEnvelope: {
      mode: semanticEnvelopeMode(),
      semanticMatchesModel: semanticEnvelopeMatches(model),
      applied: Boolean(native.clientInstructionEnvelope)
    },
    generation: {
      maxOutputTokens: generation.maxOutputTokens ?? null,
      thinkingConfig: generation.thinkingConfig || null,
      toolMode: wire?.request?.toolConfig?.functionCallingConfig?.mode || 'AUTO'
    },
    toolsSummary: {
      declared: tools.length,
      wireDeclarations: (wire?.request?.tools || []).reduce((n, item) => n + (item.functionDeclarations?.length || 0), 0),
      legacyMapped: legacyAdapter.mappingCount,
      views: toolViews
    },
    tools
  };
}

function diagnoseRequestFile(filePath, options = {}) {
  const raw = filePath === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(filePath, 'utf8');
  const parsed = JSON.parse(raw);
  return diagnoseClientRequest(parsed, options);
}

module.exports = { diagnoseClientRequest, diagnoseRequestFile, detectProtocol };
