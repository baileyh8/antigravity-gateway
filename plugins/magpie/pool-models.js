"use strict";

const { accountModels } = require("./account-models");

// Refresh through each account's fixed exit, serially. A withdrawn/paused login
// cannot publish a model via another login's old cached catalog.
async function poolModels(pool, proxies, signal) {
  const catalogs = [];
  for (const [id, entry] of pool.entries) {
    signal?.throwIfAborted();
    try {
      const models = await accountModels(pool, proxies, { metadata: { routingId: id } }, signal);
      catalogs.push({ entry, models });
    } catch (error) {
      signal?.throwIfAborted();
      if (pool.isCurrentEntry(entry)) {
        pool.observeAccountFailure(entry, error, { source: "model_discovery" });
        entry.modelCatalogChecked = true;
        entry.supportedModels = null;
      }
    }
  }
  const result = {};
  for (const { entry, models } of catalogs) {
    if (!pool.isCurrentEntry(entry) || entry.account.enabled === false ||
        !pool.isAccountHealthy(entry) || !proxies.boundProxy(entry.account.id)) continue;
    for (const [id, info] of Object.entries(models)) {
      if (!entry.supportedModels?.has(id)) continue;
      if (!result[id]) { result[id] = { ...info, limit: { ...info.limit } }; continue; }
      // The pool can rotate to any eligible account. Only publish capabilities
      // and limits that work across its grants for this model.
      result[id].capabilities.input.image &&= info.capabilities.input.image;
      result[id].capabilities.input.video &&= info.capabilities.input.video;
      for (const key of ["context", "output"]) {
        const value = info.limit[key];
        if (value > 0) result[id].limit[key] = Math.min(result[id].limit[key] || value, value);
      }
    }
  }
  return result;
}

module.exports = { poolModels };
