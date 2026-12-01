"use strict";

const { poolModels } = require("./pool-models");
const { isPoolLogin, POOL_NAME } = require("./pool-identity");
const { MAX_CONCURRENCY } = require("../../src/admission-control");
const { accountUsage } = require("./account-usage");
const { createChatFetch } = require("./chat-fetch");
const { CAPTURED_IMAGE_MODEL } = require("../../src/image-model-config");
const { grantedImage } = require("./image-route");

// The runtime owns its data directory and grants. Magpie stores only a login
// reference. The base URL names the in-process fetch route; it has no listener.
function createMagpieProvider(getRuntime, loginMethods) {
  const id = "agyembedded";
  const baseURL = "https://agy-embedded.invalid/v1";
  return {
    config: async (config) => {
      config.provider ??= {};
      config.provider[id] = {
        name: "AGY",
        npm: "@ai-sdk/openai-compatible",
        api: baseURL,
        models: {},
      };
    },
    provider: {
      id,
      async models(_provider, { auth, signal }) {
        if (!isPoolLogin(auth)) return {};
        const runtime = await getRuntime();
        const models = await poolModels(
          runtime.pool,
          runtime.proxies,
          signal,
        );
        const drawer = [...runtime.pool.entries.values()].find(entry =>
          entry.account.enabled !== false && runtime.pool.isAccountHealthy(entry) &&
          runtime.proxies.boundProxy(entry.account.id) && grantedImage(entry));
        // Google may list a drawable only in imageGenerationModelIds, outside
        // its list of chat models. Its grant still belongs to this same account.
        if (drawer) {
          models[CAPTURED_IMAGE_MODEL] = {
            name: drawer.provider.modelInfo?.(CAPTURED_IMAGE_MODEL)?.displayName || CAPTURED_IMAGE_MODEL,
            limit: {},
            capabilities: { input: { text: true, image: true }, output: { image: true, text: false } },
          };
        } else {
          delete models[CAPTURED_IMAGE_MODEL];
        }
        return Object.fromEntries(
          Object.entries(models)
            .filter(([id]) => !runtime.modelSettings?.isDisabled(id))
            .map(([id, model]) => {
              const setting = runtime.modelSettings?.get(id) || {};
              return [
                id,
                {
                  ...model,
                  name: setting.displayName || model.name,
                  limit: {
                    ...model.limit,
                    ...(setting.contextWindow
                      ? { context: setting.contextWindow }
                      : {}),
                    ...(setting.maxOutputTokens
                      ? { output: setting.maxOutputTokens }
                      : {}),
                  },
                },
              ];
            }),
        );
      },
    },
    auth: {
      provider: id,
      maxConcurrency: MAX_CONCURRENCY,
      methods: loginMethods,
      async usage(getAuth) {
        if (isPoolLogin(await getAuth())) return { user: POOL_NAME, windows: [] };
        return accountUsage((await getRuntime()).pool, getAuth);
      },
      async loader(getAuth) {
        const { routing, schemas } = await getRuntime();
        return { baseURL, fetch: createChatFetch(routing, getAuth, schemas) };
      },
    },
  };
}

module.exports = { createMagpieProvider };
