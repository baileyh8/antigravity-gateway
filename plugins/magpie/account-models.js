'use strict';

// Magpie asks on behalf of one login. The pool owns model discovery and
// revocation; another account's catalog must not fill a missing grant.
async function accountModels(pool, proxies, login, signal) {
  const id = login?.metadata?.routingId;
  const entry = pool.entries.get(id);
  if (!entry || entry.account.enabled === false || !pool.isAccountHealthy(entry)) return {};
  const binding = proxies.boundProxy(id);
  if (!binding) return {};
  const release = proxies.holdBinding(id, binding);
  try {
    signal?.throwIfAborted();
    const listed = await pool.discoverEntryModels(entry, signal);
    signal?.throwIfAborted();
    if (!pool.isCurrentEntry(entry) || entry.account.enabled === false || !pool.isAccountHealthy(entry)) return {};
    const granted = listed.filter(model => entry.supportedModels?.has(model));
    return Object.fromEntries(granted.map(model => {
      const info = entry.provider.modelInfo?.(model) || {};
      const limit = {};
      if (info.maxTokens > 0) limit.context = info.maxTokens;
      if (info.maxOutputTokens > 0) limit.output = info.maxOutputTokens;
      const image = typeof info.supportsImages === 'boolean' ? info.supportsImages
        : Object.entries(info.supportedMimeTypes || {}).some(([type, supported]) =>
          supported === true && type.toLowerCase().startsWith('image/'));
      return [model, { name: info.displayName || model, limit, capabilities: { input: { text: true, image } },
        ...(typeof info.supportsThinking === 'boolean' ? { reasoning: info.supportsThinking } : {}) }];
    }));
  } finally {
    release();
  }
}

module.exports = { accountModels };
