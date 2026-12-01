'use strict';

const crypto = require('node:crypto');
const { retainedBytes } = require('./resource-budget');
const { detectNativeCompaction } = require('./agy-client-compaction');
const { capturedNativeClient } = require('./agy-client-profile');
const { pendingToolCallsFromHistory, trailingToolResultIds } = require('./tool-history');

const DEFAULT_TTL_MS = 60 * 60_000;
const DEFAULT_CAPACITY = 2000;

class SessionIdentityError extends Error {
  constructor(message, code) { super(message); this.name = 'SessionIdentityError'; this.code = code; this.status = 409; }
}

function firstString(...values) {
  for (const value of values) if (typeof value === 'string' && value.trim()) return value.trim();
  return '';
}

function header(req, name) {
  const value = req?.headers?.[name];
  return Array.isArray(value) ? value[0] : value;
}

function digest(...values) {
  return crypto.createHash('sha256').update(values.map((value) => String(value || '')).join('\0')).digest('hex');
}

function safeLabel(value) {
  return String(value || 'unknown-client').replace(/[^A-Za-z0-9._+:/-]+/g, '_').slice(0, 48) || 'unknown-client';
}

function explicitClientId(req, payload = {}) {
  const dshUserId = firstString(header(req, 'x-deepseek-harness-user-id'));
  return firstString(
    header(req, 'x-client-id'),
    header(req, 'x-agent-id'),
    header(req, 'x-client-name'),
    payload?.metadata?.client_id,
    payload?.metadata?.agent_id,
    payload?.client_id,
    payload?.agent_id,
    dshUserId ? `deepseek-harness/${dshUserId}` : ''
  );
}

function clientIdentity(req, payload = {}) {
  return explicitClientId(req, payload) || firstString(header(req, 'user-agent'), 'unknown-client');
}

function explicitSessionId(req, payload = {}, { legacy = true, cacheKey = true, thread = true } = {}) {
  const session = firstString(
    header(req, 'x-session-id'),
    header(req, 'x-claude-session-id'),
    header(req, 'x-claude-code-session-id'),
    header(req, 'x-codex-session-id'),
    header(req, 'x-deepseek-harness-session-id'),
    header(req, 'x-client-session-id'),
    header(req, 'session-id'),
    header(req, 'session_id'),
    header(req, 'conversation-id'),
    header(req, 'x-conversation-id'),
    payload?.metadata?.session_id,
    payload?.metadata?.conversation_id,
    cacheKey ? payload?.prompt_cache_key : '',
    payload?.session_id,
    payload?.conversation_id,
    // Retained last for clients that historically used these fields as their
    // only stable conversation identifier.
    legacy ? payload?.metadata?.user_id : '',
    legacy ? payload?.user : ''
  );
  if (!thread) return session;
  const own = firstString(header(req, 'thread-id'), header(req, 'x-codex-thread-id'), header(req, 'x-thread-id'),
    payload?.metadata?.thread_id, payload?.thread_id);
  // Codex session-id / prompt_cache_key can identify an entire agent tree.
  // Native state and response ownership belong to the individual thread. Keep
  // root-only identities unchanged so existing signed history remains usable.
  return own && session && own !== session ? JSON.stringify(['thread', session, own]) : own || session;
}

function explicitParentSessionId(req, payload = {}) {
  return firstString(
    header(req, 'x-parent-session-id'),
    header(req, 'parent-session-id'),
    payload?.metadata?.parent_session_id,
    payload?.metadata?.parent_conversation_id,
    payload?.parent_session_id,
    payload?.parent_conversation_id
  );
}

function explicitAffinityId(req, payload = {}) {
  return firstString(
    header(req, 'x-routing-affinity-id'),
    header(req, 'x-affinity-id'),
    payload?.metadata?.routing_affinity_id,
    payload?.metadata?.affinity_id,
    payload?.routing_affinity_id,
    payload?.affinity_id,
    header(req, 'x-session-affinity')
  );
}

function credentialScope(req) {
  const authorization = firstString(header(req, 'authorization'), header(req, 'x-api-key'));
  const address = String(req?.socket?.remoteAddress || '');
  return digest(authorization, address);
}

function clientScope(req, payload = {}) {
  return digest(credentialScope(req), clientIdentity(req, payload));
}

function responseScope(req, payload = {}) {
  return digest(clientScope(req, payload), explicitSessionId(req, payload));
}

function callerScope(req) {
  return responseScope(req);
}

function responseToolCallProof(item) {
  if (!item || item.role != null || typeof item.id !== 'string' || !item.id
      || typeof item.call_id !== 'string' || !item.call_id || typeof item.name !== 'string') return null;
  const kind = item.type === 'custom_tool_call' ? 'custom' : item.type === 'function_call' ? 'function' : null;
  if (!kind) return null;
  const input = kind === 'custom' ? item.input : item.arguments;
  if (typeof input !== 'string') return null;
  // The issued item ID distinguishes identical calls made in different turns.
  const proof = digest(JSON.stringify([item.id, item.call_id, item.type, item.name, item.namespace ?? null, input]));
  return { proof, kind };
}

function fallbackSeed(payload = {}, normalized = {}) {
  const first = normalized.messages?.find((message) => message?.role === 'user') || normalized.messages?.[0] || {};
  return JSON.stringify({
    model: normalized.model || payload.model || '',
    role: first.role || '',
    text: String(first.text || '').slice(0, 4096),
    media: (first.parts || []).filter((part) => part?.type === 'media').slice(0, 4)
      .map((part) => ({ id: part.id, mediaType: part.mediaType, filename: part.filename }))
  });
}

function auxiliaryScope(req, normalized, taskProvider = '') {
  const dsh = firstString(header(req, 'x-deepseek-harness-session-id'));
  if (!dsh) return '';
  if (dsh && header(req, 'x-deepseek-harness-compact') === '1') return 'compaction';
  // Clients can send no-tool auxiliary and main tool requests under one ID.
  // Partition the declared tool surface, not natural-language intent. A tool
  // result stays on the main task even if the client omitted its definitions.
  if (normalized.tools?.length === 0 && !(normalized.messages || []).some(message => (
    (message.parts || []).some(part => part?.type === 'tool_result')
  ))) return 'no-client-tools';
  return '';
}

class SessionManager {
  constructor({ ttlMs = DEFAULT_TTL_MS, capacity = DEFAULT_CAPACITY, maxBytes = Number(process.env.ANTIGRAVITY_GATEWAY_SESSION_CACHE_BYTES || 64 * 1024 * 1024) } = {}) {
    this.ttlMs = Math.max(60_000, Number(ttlMs) || DEFAULT_TTL_MS);
    this.capacity = Math.max(100, Number(capacity) || DEFAULT_CAPACITY);
    this.maxBytes = Math.max(1024, Number(maxBytes) || 64 * 1024 * 1024);
    this.bytes = 0;
    this.responseBytes = new Map();
    this.responses = new Map();
    this.aliases = new Map();
    this.toolOwners = new Map();
    this.toolBindings = new Map();
  }

  cleanup() {
    const cutoff = Date.now() - this.ttlMs;
    for (const [id, value] of this.responses) if (value.at < cutoff) this.deleteResponse(id);
    for (const [id, value] of this.aliases) if (value.at < cutoff) this.aliases.delete(id);
    for (const binding of this.toolBindings.values()) if (binding.at < cutoff) this.removeToolBinding(binding);
    while (this.responses.size > this.capacity || this.bytes > this.maxBytes) this.deleteResponse(this.responses.keys().next().value);
    while (this.aliases.size > this.capacity * 2) this.aliases.delete(this.aliases.keys().next().value);
    while (this.toolBindings.size > this.capacity) this.removeToolBinding(this.toolBindings.values().next().value);
  }

  removeToolBinding(binding) {
    this.toolBindings.delete(binding.bindingKey);
    const owners = this.toolOwners.get(binding.lookupKey);
    owners?.delete(binding.sessionId);
    if (!owners?.size) this.toolOwners.delete(binding.lookupKey);
  }

  toolOwner(taskProvider, clientId, ids) {
    let matches;
    for (const id of ids) {
      const owners = this.toolOwners.get(digest(taskProvider, clientId, id));
      if (!owners?.size) throw new SessionIdentityError('工具结果找不到当前客户端的活动任务。', 'tool_session_not_found');
      matches = matches ? new Set([...matches].filter(sessionId => owners.has(sessionId))) : new Set(owners.keys());
    }
    if (matches?.size !== 1) throw new SessionIdentityError('工具结果无法唯一关联到一个活动任务，请提供明确的会话 ID。', 'tool_session_ambiguous');
    const lookup = this.toolOwners.get(digest(taskProvider, clientId, ids[0]));
    return lookup.get([...matches][0]);
  }

  bindToolCalls(identity, calls) {
    if (!identity.anonymousTask || !identity.taskProvider) return;
    this.cleanup();
    for (const binding of this.toolBindings.values()) {
      if (binding.taskProvider === identity.taskProvider && binding.clientId === identity.clientId
          && binding.sessionId === identity.sessionId) this.removeToolBinding(binding);
    }
    for (const call of calls || []) {
      if (!call?.id) continue;
      const lookupKey = digest(identity.taskProvider, identity.clientId, call.id);
      const bindingKey = digest(lookupKey, identity.sessionId);
      const binding = { lookupKey, bindingKey, taskProvider: identity.taskProvider, clientId: identity.clientId,
        sessionId: identity.sessionId, routingKey: identity.routingKey, at: Date.now() };
      const owners = this.toolOwners.get(lookupKey) || new Map();
      owners.set(identity.sessionId, binding);
      this.toolOwners.set(lookupKey, owners);
      this.toolBindings.set(bindingKey, binding);
    }
    this.cleanup();
  }

  deleteResponse(id) {
    this.bytes -= this.responseBytes.get(id) || 0;
    this.responseBytes.delete(id);
    this.responses.delete(id);
  }

  alias(kind, scope, raw) {
    const aliasKey = digest(`${kind}\0${scope}\0${raw}`);
    let entry = this.aliases.get(aliasKey);
    if (!entry) {
      entry = { id: aliasKey, at: Date.now() };
      this.aliases.set(aliasKey, entry);
    } else entry.at = Date.now();
    return entry.id;
  }

  resolveIdentity(req, payload = {}, normalized = {}, previous = null, { taskProvider = '' } = {}) {
    this.cleanup();
    const scope = clientScope(req, payload);
    const explicit = explicitSessionId(req, payload);
    const routingSession = explicitSessionId(req, payload, { thread: false });
    const parent = explicitParentSessionId(req, payload);
    const explicitAffinity = explicitAffinityId(req, payload);
    const fallback = fallbackSeed(payload, normalized);
    const nativeExplicit = taskProvider ? explicitSessionId(req, payload, { legacy: false, cacheKey: false }) : explicit;
    const conversationRaw = firstString(nativeExplicit, explicit, fallback);
    const affinityRaw = firstString(explicitAffinity, parent, routingSession, explicit, fallback);
    const auxiliary = auxiliaryScope(req, normalized, taskProvider);
    const nativeCompaction = detectNativeCompaction(req, normalized);
    const nativeClientProfile = capturedNativeClient(req, normalized);
    const reliableConversation = Boolean(previous?.sessionId || (taskProvider ? nativeExplicit
      : explicitSessionId(req, payload, { legacy: false })));
    let anonymousTask = Boolean(previous?.anonymousTask), owner;
    if (taskProvider && !reliableConversation) {
      anonymousTask = true;
      const ids = trailingToolResultIds(normalized);
      if (ids.length) {
        try { owner = this.toolOwner(taskProvider, scope, ids); }
        catch (error) {
          throw error;
        }
      }
    }
    return {
      clientId: scope,
      clientLabel: safeLabel(clientIdentity(req, payload)),
      sessionId: previous?.sessionId || owner?.sessionId || (anonymousTask
        ? digest('anonymous-task', taskProvider, scope, crypto.randomUUID())
        : this.alias('conversation', scope, conversationRaw)),
      routingKey: previous?.routingKey || owner?.routingKey || this.alias('affinity', scope, affinityRaw),
      requestId: `req_${crypto.randomUUID().replaceAll('-', '')}`,
      ...(auxiliary ? { auxiliaryScope: auxiliary } : {}),
      ...(nativeCompaction ? { nativeCompaction } : {}),
      ...(nativeClientProfile ? { nativeClientProfile } : {}),
      sessionSource: previous?.sessionId ? 'previous_response' : owner ? 'tool_result' : anonymousTask ? 'anonymous' : explicit ? 'explicit' : 'fallback',
      affinitySource: previous?.routingKey ? 'previous_response' : explicitAffinity ? 'explicit' : parent ? 'parent' : explicit ? 'conversation' : 'fallback',
      // A legacy user identifier or a prompt fingerprint is not evidence of
      // one conversation. Never attach such a caller to saved upstream history.
      reuseConversation: reliableConversation,
      ...(taskProvider ? { taskProvider } : {}),
      ...(anonymousTask ? { anonymousTask: true } : {})
    };
  }

  resolve(req, payload = {}, normalized = {}, previous = null) {
    return this.resolveIdentity(req, payload, normalized, previous).sessionId;
  }

  getResponse(id, req, payload = {}) {
    this.cleanup();
    const response = this.responses.get(String(id || ''));
    if (!response || response.scope !== responseScope(req, payload)) return null;
    response.at = Date.now();
    this.responses.delete(String(id));
    this.responses.set(String(id), response);
    return response;
  }

  hasResponse(id) {
    this.cleanup();
    return this.responses.has(String(id || ''));
  }

  recoverResponseToolCalls(req, payload, messages) {
    if (!Array.isArray(payload.input) || !explicitSessionId(req, payload, { legacy: false })) return [];
    const pending = pendingToolCallsFromHistory(messages);
    if (!pending.size) return [];
    const proofs = new Map();
    for (const item of payload.input) {
      const kind = pending.get(item?.call_id);
      if (!kind) continue;
      const issued = responseToolCallProof(item);
      if (issued?.kind === kind) proofs.set(issued.proof, [item.call_id, kind]);
    }
    if (!proofs.size) return [];
    this.cleanup();
    const scope = responseScope(req, payload);
    const recovered = [];
    // Only responses that are still stored can establish provenance. Looking
    // up proof neither extends their lifetime nor consumes another branch.
    for (const response of this.responses.values()) {
      if (response.scope !== scope) continue;
      for (const proof of response.issuedToolCallProofs || []) {
        const call = proofs.get(proof);
        if (!call) continue;
        recovered.push(call);
        proofs.delete(proof);
      }
      if (!proofs.size) break;
    }
    return recovered;
  }

  bindResponse(id, req, value, payload = {}, output = []) {
    this.cleanup();
    this.deleteResponse(id);
    if (payload.store === false) return false;
    const entry = { ...value, scope: responseScope(req, payload), at: Date.now() };
    const proofs = output.map(item => responseToolCallProof(item)?.proof).filter(Boolean);
    if (proofs.length) entry.issuedToolCallProofs = proofs;
    const bytes = retainedBytes(entry);
    if (bytes > this.maxBytes) return false;
    this.responses.set(id, entry);
    this.responseBytes.set(id, bytes); this.bytes += bytes;
    this.cleanup();
    return true;
  }
}

module.exports = {
  SessionManager,
  SessionIdentityError,
  callerScope,
  clientScope,
  credentialScope,
  explicitAffinityId,
  explicitClientId,
  explicitParentSessionId,
  explicitSessionId,
  fallbackSeed,
  responseScope
};
