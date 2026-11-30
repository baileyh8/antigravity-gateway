"use strict";
const crypto = require("node:crypto");
const { OAuthFlow } = require("../../src/oauth-flow");
const { poolLogin } = require("./pool-identity");

function loginReference(account) {
  return {
    type: "success",
    key: "agy-reference-" + account.id,
    metadata: { email: account.email, routingId: account.id, kind: "quota" },
  };
}
function loginMethods(getRuntime, options = {}) {
  return [
    {
      type: "oauth",
      label: "Google 账号授权",
      prompts: [
        {
          type: "text",
          key: "proxyId",
          message: "出口 ID（先在 AGY 页面添加代理）",
        },
      ],
      async authorize({ proxyId } = {}, { signal } = {}) {
        const runtime = await getRuntime();
        const proxy = runtime.proxies.state.proxies.find(
          (row) => row.id === proxyId,
        );
        if (!proxy) throw new Error("请在 AGY 页面创建出口，再输入出口 ID");
        const temporaryId = "oauth-" + crypto.randomUUID();
        runtime.proxies.bind(temporaryId, proxyId);
        const release = runtime.proxies.holdBinding(temporaryId, proxy);
        const flow = new OAuthFlow({
          agyPath: options.agyPath || "",
          fetchImpl: runtime.proxies.accountFetch(
            temporaryId,
            runtime.fetchImpl,
          ),
          openBrowserImpl: async () => false,
        });
        let ready;
        const waiting = new Promise((resolve) => {
          ready = resolve;
        });
        const abort = () =>
          flow.active?.submit("http://localhost/?error=cancelled");
        signal?.addEventListener("abort", abort, { once: true });
        const done = flow
          .start({
            onReady: ({ url }) => {
              ready(url);
              if (signal?.aborted) abort();
            },
          })
          .then((account) => {
            signal?.throwIfAborted();
            const saved = runtime.store.save(account, { newGrant: true });
            runtime.proxies.bind(saved.id, proxyId);
            runtime.pool.reload();
            void runtime.quota.refreshAccount(saved.id).catch(() => {});
            return loginReference(saved);
          })
          .finally(() => {
            signal?.removeEventListener("abort", abort);
            release();
            runtime.proxies.bind(temporaryId, null);
          });
        done.catch((error) => ready({ error }));
        const url = await waiting;
        if (url?.error) throw url.error;
        return {
          url,
          method: "code",
          instructions: "完成 Google 授权后，粘贴回调地址或授权码。",
          async callback(code, { signal: callbackSignal } = {}) {
            callbackSignal?.throwIfAborted();
            if (code) flow.submit(code);
            const cancel = () =>
              flow.active?.submit("http://localhost/?error=cancelled");
            callbackSignal?.addEventListener("abort", cancel, { once: true });
            try {
              const result = await done;
              callbackSignal?.throwIfAborted();
              return result;
            } finally {
              callbackSignal?.removeEventListener("abort", cancel);
            }
          },
        };
      },
    },
    {
      type: "api",
      label: "关联已导入的 AGY 账号",
      keyless: true,
      prompts: [{ type: "text", key: "id", message: "AGY 页面显示的账号 ID" }],
      async authorize({ id }) {
        const runtime = await getRuntime();
        const account = runtime.store.list().find((row) => row.id === id);
        if (!account || !runtime.proxies.boundProxy(id))
          return { type: "failed", error: "账号不存在或未绑定出口" };
        return loginReference(account);
      },
    },
    {
      type: "api",
      label: "启用 AGY 账号池（调用入口）",
      keyless: true,
      async authorize() { return poolLogin(); },
    },
  ];
}
module.exports = { loginMethods };
