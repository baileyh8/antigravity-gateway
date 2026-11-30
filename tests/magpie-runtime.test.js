"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const net = require("node:net");
const { createRuntime } = require("../plugins/magpie/runtime");
const { startManagement } = require("../plugins/magpie/management");
const { loginMethods } = require("../plugins/magpie/login");

test("installed runtime isolates its store and authenticates management; imported grants retain their binding", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-plugin-runtime-"));
  let runtime;
  t.after(async () => {
    await runtime?.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  runtime = await createRuntime({ dataDir });
  const probe = net.createServer();
  await new Promise((r) => probe.listen(0, "127.0.0.1", r));
  const port = probe.address().port;
  await new Promise((r) => probe.close(r));
  await startManagement(runtime, { port });
  const base = "http://127.0.0.1:" + port + "/";
  const html = await fetch(base).then((r) => r.text());
  const token = html.match(/const token\s*=\s*["']([a-f0-9]{64})["']/)[1];
  async function request(route, body, method) {
    return fetch(base + "_admin/v1/" + route, {
      method: method || (body ? "POST" : "GET"),
      headers: {
        "x-agy-admin-token": token,
        "content-type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  }
  assert.equal((await fetch(base + "_admin/v1/accounts")).status, 401);
  assert.equal(
    (
      await fetch(base, { headers: { origin: "https://unrelated.invalid" } })
    ).headers.get("access-control-allow-origin"),
    null,
  );
  for (const route of [
    "health",
    "overview",
    "accounts",
    "usage",
    "models",
    "proxies",
    "logs/requests",
  ]) {
    const result = await request(route);
    assert.equal(result.status, 200, route);
  }
  assert.equal(
    (await request("proxies", { id: "fixture", url: "http://127.0.0.1:1" }))
      .status,
    200,
  );
  const imported = await request("accounts/import", {
    proxyId: "fixture",
    account: {
      id: "fixture",
      email: "fixture@example.invalid",
      enabled: false,
      accessToken: "synthetic",
    },
  });
  assert.equal(imported.status, 200);
  assert.equal(runtime.proxies.boundProxy("fixture").id, "fixture");
  const login = await loginMethods(async () => runtime)[1].authorize({
    id: "fixture",
  });
  assert.equal(login.type, "success");
  assert.equal(login.metadata.routingId, "fixture");
  assert.ok(!JSON.stringify(login).includes("synthetic"));
  assert.equal(
    (await request("accounts/fixture/proxy", { proxyId: "fixture" }, "PUT"))
      .status,
    200,
  );
  assert.equal(
    (
      await request("accounts/import", {
        proxyId: "missing",
        account: { id: "other", accessToken: "synthetic" },
      })
    ).status,
    400,
  );
  assert.equal(runtime.store.list().length, 1);
});
