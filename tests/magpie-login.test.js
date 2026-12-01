"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { AccountStore } = require("../src/account-store");
const { AccountPool } = require("../src/account-pool");
const { ProxyManager } = require("../src/proxy-manager");
const { AdminOAuth } = require("../src/admin-oauth");
const { OAuthFlow } = require("../src/oauth-flow");
const { loginMethods } = require("../plugins/magpie/login");

function fixture(t) {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-oauth-"));
  const store = new AccountStore({ configDir });
  const proxies = new ProxyManager({ configDir, agentFactory: () => ({ close() {} }) });
  const pool = new AccountPool({ store, proxyManager: proxies, providerFactory: () => ({}) });
  t.after(async () => {
    pool.stop();
    await proxies.close();
    fs.rmSync(configDir, { recursive: true, force: true });
  });
  proxies.upsert({ id: "exit", url: "http://127.0.0.1:18080" });
  store.save({ id: "saved", email: "saved@example.invalid", accessToken: "old", enabled: false, weight: 9 }, { proxyId: "exit" });
  pool.reload();
  const requests = [], refreshed = [];
  const runtime = {
    store, proxies, pool, requests, refreshed,
    quota: { async refreshAccount(id) { refreshed.push(id); } },
    async fetchImpl(url, init) {
      assert.equal(init.nativeProxy, "http://127.0.0.1:18080/");
      assert.ok(init.dispatcher);
      requests.push(new URL(url).pathname);
      if (url.includes("/token")) return Response.json({ access_token: "new", refresh_token: "rotated", expires_in: 3600 });
      if (url.includes("/userinfo")) return Response.json({ email: "saved@example.invalid" });
      assert.ok(url.endsWith(":loadCodeAssist"));
      return Response.json({ cloudaicompanionProject: { id: "fixture-project" } });
    }
  };
  return runtime;
}

function createFlow(settings) {
  return new OAuthFlow({ ...settings, openBrowserImpl: async () => false,
    clientCredentials: [{ clientId: "fixture", clientSecret: "fixture" }], timeoutMs: 3000 });
}

for (const client of ["Magpie", "admin"]) {
  test(client + " reauthorization keeps the exit, administrative state and token ownership", async (t) => {
    const runtime = fixture(t);
    const prior = runtime.store.list()[0];
    let finish;
    if (client === "Magpie") {
      const method = loginMethods(async () => runtime, {}, createFlow)[0];
      await assert.rejects(method.authorize({ proxyId: "missing" }));
      const pending = await method.authorize({ proxyId: "exit" });
      assert.equal(pending.method, "code");
      finish = async () => {
        const result = await pending.callback("synthetic-code");
        assert.equal(result.metadata.routingId, "saved");
        assert.ok(!JSON.stringify(result).includes("accessToken"));
      };
    } else {
      const admin = new AdminOAuth({ flowFactory: createFlow, accountStore: runtime.store,
        accountPool: runtime.pool, proxyManager: runtime.proxies, quotaManager: runtime.quota, fetchImpl: runtime.fetchImpl });
      const pending = await admin.start({ proxyId: "exit" });
      assert.equal(pending.state, "waiting");
      finish = async () => {
        admin.submit(pending.id, "synthetic-code");
        await admin.current.done;
        assert.equal(admin.status(pending.id).state, "complete");
      };
    }
    assert.throws(() => runtime.proxies.upsert({ id: "exit", name: "new name" }), { status: 409 });
    assert.deepEqual(runtime.proxies.snapshot().bindings, { saved: "exit" });
    await finish();
    assert.deepEqual(runtime.requests, ["/token", "/oauth2/v2/userinfo", "/v1internal:loadCodeAssist"]);
    assert.deepEqual(runtime.refreshed, ["saved"]);
    const [saved] = runtime.store.list();
    assert.equal(saved.enabled, false);
    assert.equal(saved.weight, 9);
    assert.equal(saved.accessToken, "new");
    assert.notEqual(saved.grantGeneration, prior.grantGeneration);
    assert.deepEqual(runtime.pool.entries.get("saved").account, saved);
    assert.equal(runtime.proxies.bindingUsers.size, 0);
  });
}

for (const action of ["cancel", "expire"]) {
  test("admin " + action + " releases the selected exit and preserves the original grant", async t => {
    const runtime = fixture(t);
    let now = Date.now();
    const admin = new AdminOAuth({ flowFactory: createFlow, accountStore: runtime.store,
      accountPool: runtime.pool, proxyManager: runtime.proxies, fetchImpl: runtime.fetchImpl, now: () => now });
    const pending = await admin.start({ proxyId: "exit" });
    if (action === "cancel") admin.cancel(pending.id);
    else { now += 7 * 60_000; admin.status(); }
    await admin.current.done;
    assert.equal(runtime.store.list()[0].accessToken, "old");
    assert.equal(runtime.proxies.bindingUsers.size, 0);
    assert.equal(runtime.requests.length, 0);
    assert.equal(admin.status().state, action === "cancel" ? "cancelled" : "failed");
  });
}

test("Magpie callback cancellation stops an in-flight exchange", async t => {
  const runtime = fixture(t);
  let started;
  const exchanging = new Promise(resolve => { started = resolve; });
  runtime.fetchImpl = async (_, { signal }) => new Promise((resolve, reject) => {
    started();
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  const method = loginMethods(async () => runtime, {}, createFlow)[0];
  const pending = await method.authorize({ proxyId: "exit" });
  const cancel = new AbortController();
  const done = pending.callback("code", { signal: cancel.signal });
  await exchanging;
  cancel.abort();
  await assert.rejects(done);
  assert.equal(runtime.store.list()[0].accessToken, "old");
  assert.equal(runtime.proxies.bindingUsers.size, 0);
  assert.equal(runtime.proxies.active.get("exit"), 0);
});
