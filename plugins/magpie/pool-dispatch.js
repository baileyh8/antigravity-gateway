"use strict";

const { createHash } = require("node:crypto");
const { isPoolLogin } = require("./pool-identity");

// One persistent AccountPool owns admission and affinity. No host selection
// hook, ticket header, credential copy or additional usage report is needed.
function createPoolDispatch(pool, proxies) {
  const lifetime = new AbortController();
  const discovering = new WeakMap();
  async function dispatch(getAuth, headers, normalized, model, options = {}) {
    if (!isPoolLogin(await getAuth())) throw Object.assign(
      new Error("此登录仅用于显示额度；请在 Magpie 启用并授权 AGY 账号池入口"),
      { status: 403, code: "quota_identity_only" });
    const signal = options.signal ? AbortSignal.any([options.signal, lifetime.signal]) : lifetime.signal;
    signal.throwIfAborted();
    await pool.waitForModelCapacity(model, signal);
    for (const [id, entry] of pool.entries) {
      if (entry.account.enabled === false || !pool.isAccountHealthy(entry) ||
          !proxies.boundProxy(id) || entry.modelCatalogChecked) continue;
      let job = discovering.get(entry);
      if (!job) {
        const binding = proxies.boundProxy(id);
        const release = proxies.holdBinding(id, binding);
        job = pool.discoverEntryModels(entry, signal).catch(error => {
          if (!signal.aborted && pool.isCurrentEntry(entry)) {
            pool.observeAccountFailure(entry, error, { source: "model_discovery" });
            entry.modelCatalogChecked = true;
            entry.supportedModels = null;
          }
        }).finally(() => { release(); discovering.delete(entry); });
        discovering.set(entry, job);
      }
      await job;
      signal.throwIfAborted();
    }
    const allowedIds = new Set([...pool.entries].filter(([id, entry]) =>
      proxies.boundProxy(id) && entry.supportedModels?.has(model)).map(([id]) => id));
    const session = new Headers(headers).get("x-magpie-session") || "";
    // Session is an affinity hint, never authorization. A bounded digest avoids
    // storing arbitrary client-supplied identifiers in the persistent pool.
    const routingKey = session ? createHash("sha256").update(session).digest("hex") : "";
    const opts = { ...options, signal, routingKey, sessionId: session };
    const lease = await pool.acquireManaged(model, opts, new Set(), { allowedIds });
    if (!lease) throw pool.noAccountError(model);
    let release;
    try {
      signal.throwIfAborted();
      const entry = lease.entry;
      if (!allowedIds.has(entry.account.id) || !pool.isCurrentEntry(entry) ||
          !entry.supportedModels?.has(model) || !pool.isEntryEligible(entry, model, new Set())) {
        if (pool.quotaProtected(entry, model)) throw Object.assign(new Error("模型额度已到保留线"),
          { status: 429, code: "quota_reserve_reached" });
        throw Object.assign(new Error("账号状态已变化"), { status: 409, code: "account_changed" });
      }
      release = proxies.holdBinding(entry.account.id, proxies.boundProxy(entry.account.id));
      return await pool.executeWithPool(model, opts, { admitted: lease,
        failureSource: "model_request", invoke: (chosen, sendOptions) => chosen.provider.send(normalized, model, sendOptions) });
    } finally {
      release?.();
      lease.release();
    }
  }
  return { dispatch, close() { lifetime.abort(); } };
}

module.exports = { createPoolDispatch };
