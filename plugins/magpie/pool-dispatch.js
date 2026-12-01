"use strict";

const { createHash } = require("node:crypto");
const { requirePoolLogin } = require("./pool-identity");
const { grantedImage, validateImageResult } = require("./image-route");
const { acceptsVideoTypes } = require("./account-models");

function videoTypes(normalized) {
  const types = new Set();
  for (const message of normalized.messages || []) {
    for (const part of message.parts || []) {
      if (part.type === "media" && part.mediaType?.startsWith("video/")) types.add(part.mediaType);
      if (part.type === "tool_result") {
        for (const media of part.media || []) {
          if (media.mediaType?.startsWith("video/")) types.add(media.mediaType);
        }
      }
    }
  }
  return [...types];
}

// One persistent AccountPool owns admission and affinity. No host selection
// hook, ticket header, credential copy or additional usage report is needed.
function createPoolDispatch(pool, proxies, modelSettings) {
  const lifetime = new AbortController();
  const discovering = new WeakMap();
  async function dispatch(getAuth, headers, normalized, model, options = {}) {
    await requirePoolLogin(getAuth);
    const signal = options.signal ? AbortSignal.any([options.signal, lifetime.signal]) : lifetime.signal;
    signal.throwIfAborted();
    await pool.waitForModelCapacity(model, signal);
    for (const [id, entry] of pool.entries) {
      if (entry.account.enabled === false || !pool.isAccountHealthy(entry) ||
          !proxies.boundProxy(id) || entry.modelCatalogChecked || (entry.catalogRetryAt || 0) > pool.now()) continue;
      let job = discovering.get(entry);
      if (!job) {
        const binding = proxies.boundProxy(id);
        const release = proxies.holdBinding(id, binding);
        job = pool.discoverEntryModels(entry, signal).catch(error => {
          if (!signal.aborted && pool.isCurrentEntry(entry)) {
            pool.observeAccountFailure(entry, error, { source: "model_discovery" });
            entry.catalogRetryAt = pool.now() + 5000;
          }
        }).finally(() => { release(); discovering.delete(entry); });
        discovering.set(entry, job);
      }
      await job;
      signal.throwIfAborted();
    }
    const requiredVideo = videoTypes(normalized);
    const supports = entry => entry.modelCatalogChecked && entry.supportedModels?.has(model) && (!options.imagePath || grantedImage(entry))
      && (!requiredVideo.length || acceptsVideoTypes(entry.provider.modelInfo?.(model), requiredVideo));
    const grants = [...pool.entries].filter(([id, entry]) => proxies.boundProxy(id) &&
      entry.account.enabled !== false && pool.isAccountHealthy(entry) && entry.modelCatalogChecked && entry.supportedModels?.has(model));
    const allowedIds = new Set(grants.filter(([, entry]) => supports(entry)).map(([id]) => id));
    if (requiredVideo.length && grants.length && !allowedIds.size) {
      throw Object.assign(new Error("模型当前可用账号不支持此视频输入格式"), { status: 400, code: "unsupported_video_input" });
    }
    if (options.imagePath && !allowedIds.size) throw Object.assign(new Error("当前没有绑定出口且获准的生图账号"), {
      status: 403, code: "image_model_not_granted",
    });
    const session = new Headers(headers).get("x-magpie-session") || "";
    // Session is an affinity hint, never authorization. A bounded digest avoids
    // storing arbitrary client-supplied identifiers in the persistent pool.
    const routingKey = session ? createHash("sha256").update(session).digest("hex") : "";
    const { finalize, ...dispatchOptions } = options;
    const opts = { ...dispatchOptions, signal, routingKey, sessionId: session };
    const lease = await pool.acquireManaged(model, opts, new Set(), { allowedIds });
    if (!lease) throw pool.noAccountError(model);
    let release, result;
    try {
      signal.throwIfAborted();
      if (modelSettings?.isDisabled(model)) throw Object.assign(new Error("模型已停用"), {
        status: 404, code: "model_disabled",
      });
      const entry = lease.entry;
      if (!allowedIds.has(entry.account.id) || !pool.isCurrentEntry(entry) ||
          !supports(entry) || !pool.isEntryEligible(entry, model, new Set())) {
        if (pool.quotaProtected(entry, model)) throw Object.assign(new Error("模型额度已到保留线"),
          { status: 429, code: "quota_reserve_reached" });
        throw Object.assign(new Error("账号状态已变化"), { status: 409, code: "account_changed" });
      }
      release = proxies.holdBinding(entry.account.id, proxies.boundProxy(entry.account.id));
      result = await pool.executeWithPool(model, opts, { admitted: lease,
        failureSource: "model_request", invoke: (chosen, sendOptions) => options.imagePath
          ? chosen.provider.generateImage(normalized, { ...sendOptions, singleAttempt: true }).then(validateImageResult)
          : chosen.provider.send(normalized, model, sendOptions) });
    } finally {
      release?.();
      lease.release();
    }
    return finalize ? finalize(result) : result;
  }
  return { dispatch, signal: lifetime.signal, close() { lifetime.abort(); } };
}

module.exports = { createPoolDispatch };
