"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { OAuthFlow } = require("../src/oauth-flow");
const { loginMethods } = require("../plugins/magpie/login");

test("OAuth binds its whole flow to the chosen exit and stores only a login reference in Magpie", async (t) => {
  const original = OAuthFlow.prototype.start;
  let complete, options;
  OAuthFlow.prototype.start = async function ({ onReady }) {
    options = this;
    this.active = {
      submit: () =>
        complete({
          id: "saved",
          email: "saved@example.invalid",
          accessToken: "synthetic",
        }),
    };
    onReady({ url: "https://accounts.example.invalid/authorize" });
    return new Promise((resolve) => {
      complete = resolve;
    });
  };
  t.after(() => {
    OAuthFlow.prototype.start = original;
  });
  const bindings = new Map(),
    proxy = { id: "exit" };
  let held = false,
    refreshed = false;
  const runtime = {
    proxies: {
      state: { proxies: [proxy] },
      bind: (id, p) => (p ? bindings.set(id, p) : bindings.delete(id)),
      holdBinding: (id, p) => {
        assert.equal(bindings.get(id), "exit");
        assert.equal(p, proxy);
        held = true;
        return () => (held = false);
      },
      accountFetch: (id) => {
        assert.equal(bindings.get(id), "exit");
        return () => {};
      },
    },
    store: {
      save: (a) => {
        assert.equal(held, true);
        return a;
      },
    },
    pool: { reload: () => {} },
    quota: {
      refreshAccount: async (id) => {
        assert.equal(id, "saved");
        refreshed = true;
      },
    },
  };
  const method = loginMethods(async () => runtime)[0];
  await assert.rejects(method.authorize({ proxyId: "missing" }));
  const pending = await method.authorize({ proxyId: "exit" });
  assert.equal(pending.method, "code");
  assert.equal(held, true);
  const result = await pending.callback("synthetic-code");
  assert.equal(result.metadata.routingId, "saved");
  assert.equal(held, false);
  assert.equal(refreshed, true);
  assert.deepEqual([...bindings], [["saved", "exit"]]);
  assert.ok(!JSON.stringify(result).includes("accessToken"));
  assert.ok(options.fetchImpl);
});
