'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { QUEUE_TIMEOUT_MS } = require('../../src/admission-control');
const { LOW_QUOTA_REFRESH_MS } = require('../../src/account-scheduling');

const unavailable = () => Object.assign(new Error('Account selection is no longer available'), {
  code: 'account_selection_unavailable', status: 503
});

// One router per embedded pool. The host supplies only its eligible login IDs.
// A short-lived ticket transfers the actual admission slot and affinity turn to
// fetch. Losing a ticket never authorizes another account or commits a turn.
function createAccountRouting(pool, proxyManager, { handoffMs = QUEUE_TIMEOUT_MS } = {}) {
  if (!proxyManager.requireBinding) throw new Error('Magpie account routing requires a bound proxy for every upstream fetch');
  const pending = new Map();
  const firstCatalog = new WeakMap();
  const lifetime = new AbortController();

  function cancelSelection(ticket) {
    const item = pending.get(ticket);
    if (item) {
      pending.delete(ticket);
      clearTimeout(item.timer);
      item.lease.release();
    }
  }

  async function reserve({ accounts, model, session = '', scope = '', signal }) {
    const offered = accounts.filter(id => typeof id === 'string' && proxyManager.boundProxy(id));
    const allowedIds = new Set(offered);
    if (allowedIds.size !== offered.length) throw unavailable();
    if (!allowedIds.size) throw unavailable();
    const admissionSignal = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
    admissionSignal.throwIfAborted();
    await pool.waitForModelCapacity(model, admissionSignal);
    // A restricted login must not trigger discovery on any other credential.
    const cold = [];
    for (const id of allowedIds) {
      const entry = pool.entries.get(id);
      if (!entry || entry.account.enabled === false || !pool.isAccountHealthy(entry) || entry.modelCatalogChecked) continue;
      let job = firstCatalog.get(entry);
      if (!job) {
        job = pool.discoverEntryModels(entry, admissionSignal).catch(error => {
          if (!admissionSignal.aborted && pool.isCurrentEntry(entry)) {
            pool.observeAccountFailure(entry, error, { source: 'model_discovery' });
            entry.modelCatalogChecked = true;
          }
        }).finally(() => firstCatalog.delete(entry));
        firstCatalog.set(entry, job);
      }
      cold.push(job);
    }
    if (cold.length) await Promise.all(cold);
    admissionSignal.throwIfAborted();
    for (const id of allowedIds) {
      if (!pool.entries.get(id)?.supportedModels?.has(model)) allowedIds.delete(id);
    }
    if (!allowedIds.size) throw unavailable();
    const routingKey = session && createHash('sha256').update(JSON.stringify([scope, session])).digest('hex');
    const lease = await pool.acquireManaged(model, { routingKey, signal: admissionSignal },
      new Set(), { allowedIds });
    if (!lease) {
      const held = [...allowedIds].some(id => {
        const entry = pool.entries.get(id);
        return entry && entry.account.enabled !== false && pool.isAccountHealthy(entry)
          && (!(entry.supportedModels instanceof Set) || entry.supportedModels.has(model))
          && pool.quotaProtected(entry, model);
      });
      if (held) return { status: 429, code: 'quota_reserve_reached', retryAfter: Math.ceil(LOW_QUOTA_REFRESH_MS / 1000) };
      throw unavailable();
    }
    const id = lease.entry.account.id;
    const proxy = proxyManager.boundProxy(id);
    if (!proxy || admissionSignal.aborted) {
      lease.release();
      admissionSignal.throwIfAborted();
      throw unavailable();
    }
    const ticket = randomUUID();
    const timer = setTimeout(() => cancelSelection(ticket), handoffMs);
    timer.unref?.();
    pending.set(ticket, { id, proxy, lease, session, timer });
    return { index: accounts.indexOf(id), ticket };
  }

  async function selectAccount(input) {
    try { return await reserve(input); }
    catch (error) {
      if (['queue_timeout', 'gateway_busy'].includes(error.code)) return { status: 429, code: error.code };
      if (error.code === 'direct_upstream_error' && error.status === 503 && error.retryAfterMs > 0) {
        return { status: 503, code: 'model_capacity_exhausted', retryAfter: Math.ceil(error.retryAfterMs / 1000) };
      }
      throw error;
    }
  }

  async function send(ticket, id, normalized, model, options = {}) {
    const item = pending.get(ticket);
    if (!item || item.id !== id || item.lease.model !== model ||
        item.session !== (options.routingKey || '')) throw unavailable();
    pending.delete(ticket);
    clearTimeout(item.timer);
    let releaseBinding;
    try {
      const signal = options.signal ? AbortSignal.any([options.signal, lifetime.signal]) : lifetime.signal;
      signal.throwIfAborted();
      if (!pool.isCurrentEntry(item.lease.entry) || !item.lease.entry.supportedModels?.has(model)) throw unavailable();
      if (!pool.isEntryEligible(item.lease.entry, model, new Set())) {
        if (pool.quotaProtected(item.lease.entry, model)) {
          throw Object.assign(new Error('Model quota reserve reached'), { status: 429, code: 'quota_reserve_reached' });
        }
        throw unavailable();
      }
      releaseBinding = proxyManager.holdBinding(id, item.proxy);
      return await pool.executeWithPool(model, { ...options, signal, routingKey: item.lease.routingKey }, { admitted: item.lease,
        invoke: (entry, dispatch) => entry.provider.send(normalized, model, dispatch) });
    } finally {
      releaseBinding?.();
      item.lease.release();
    }
  }

  // Consume only host-issued headers and the selected login's own metadata.
  // The translated request retains its protocol-specific sessionId separately.
  async function dispatch(getAuth, headers, normalized, model, options = {}) {
    const h = new Headers(headers);
    const ticket = h.get('x-magpie-account-ticket');
    if (!ticket) throw Object.assign(new Error('Magpie host account selection hook required'), {
      code: 'host_account_selection_required', status: 503
    });
    const login = await getAuth();
    return send(ticket, login?.metadata?.routingId, normalized, model, {
      ...options, routingKey: h.get('x-magpie-session') || ''
    });
  }

  function close() {
    lifetime.abort();
    for (const ticket of pending.keys()) cancelSelection(ticket);
  }
  return { selectAccount, cancelSelection, dispatch, close };
}

module.exports = { createAccountRouting };
