'use strict';

const { accountModels } = require('./account-models');
const { accountUsage } = require('./account-usage');
const { createChatFetch } = require('./chat-fetch');

// The runtime owns its data directory and grants. Magpie stores only a login
// reference. The base URL names the in-process fetch route; it has no listener.
function createMagpieProvider(getRuntime, loginMethods) {
  const id = 'agyembedded';
  const baseURL = 'https://agy-embedded.invalid/v1';
  return {
    config: async config => {
      config.provider ??= {};
      config.provider[id] = { name: 'AGY', npm: '@ai-sdk/openai-compatible', api: baseURL, models: {} };
    },
    provider: {
      id,
      async models(_provider, { auth, signal }) {
        if (!auth?.metadata?.routingId) return {};
        const { pool, proxies } = await getRuntime();
        return accountModels(pool, proxies, auth, signal);
      }
    },
    auth: {
      provider: id,
      methods: loginMethods,
      async selectAccount(input) {
        return (await getRuntime()).routing.selectAccount(input);
      },
      async cancelSelection(ticket) {
        (await getRuntime()).routing.cancelSelection(ticket);
      },
      async usage(getAuth) {
        return accountUsage((await getRuntime()).pool, getAuth);
      },
      async loader(getAuth) {
        const { routing, schemas } = await getRuntime();
        return { baseURL, fetch: createChatFetch(routing, getAuth, schemas) };
      }
    }
  };
}

module.exports = { createMagpieProvider };
