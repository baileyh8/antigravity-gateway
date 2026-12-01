'use strict';

const VIDEO_MIME = /^video\/[a-z0-9!#$&^_.+*-]+$/i;

function inputCapabilities(info) {
  const supports = (field, mime) => typeof info[field] === 'boolean' ? info[field]
    : Object.entries(info.supportedMimeTypes || {}).some(([type, supported]) => supported === true && mime.test(type));
  return {
    text: true,
    image: supports('supportsImages', /^image\//i),
    // Discovery can include internal paths such as video/text/timestamp.
    // Those describe annotations, not a video upload MIME type.
    video: supports('supportsVideo', VIDEO_MIME)
  };
}

function acceptsVideoTypes(info = {}, types) {
  if (!info || info.supportsVideo === false) return false;
  const listed = new Map(Object.entries(info.supportedMimeTypes || {})
    .filter(([mime]) => VIDEO_MIME.test(mime)).map(([mime, value]) => [mime.toLowerCase(), value]));
  if (!listed.size) return info.supportsVideo === true;
  return types.every(type => (listed.get(type) ?? listed.get('video/*')) === true);
}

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
      return [model, { name: info.displayName || model, limit, capabilities: { input: inputCapabilities(info) },
        ...(typeof info.supportsThinking === 'boolean' ? { reasoning: info.supportsThinking } : {}) }];
    }));
  } finally {
    release();
  }
}

module.exports = { accountModels, inputCapabilities, acceptsVideoTypes };
