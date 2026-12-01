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
const { createMagpieProvider } = require("../plugins/magpie/provider");
const { poolLogin } = require("../plugins/magpie/pool-identity");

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

  // Exercise the real logging/usage wrapper through the same provider fetch
  // installed by Magpie, while replacing only Google with a synthetic result.
  runtime.quota.stop();
  runtime.quota.refreshAccount = async () => {};
  runtime.pool.updateAccount("fixture", { enabled: true });
  const entry = runtime.pool.entries.get("fixture");
  entry.provider.modelCatalog = () => ["gemini-fixture"];
  entry.provider.modelInfo = () => ({ supportsImages: false, supportedMimeTypes: { "video/mp4": true } });
  runtime.pool.recordModelCatalog(entry, ["gemini-fixture"]);
  const inventory = (await (await request("plugin/models")).json()).data.items;
  assert.deepEqual(inventory.find(m => m.id === "gemini-fixture").inputTypes, ["文本", "视频"]);
  const mp4 = fs.readFileSync(path.join(__dirname, "../plugins/magpie/tests/two-frames.mp4"));
  entry.provider.send = async (normalized,_model,opts) => {
    const media = normalized.messages[0].parts.filter(part => part.type === "media");
    assert.equal(media.length, 1);
    assert.equal(media[0].mediaType, "video/mp4");
    assert.deepEqual(Buffer.from(media[0].data, "base64"), mp4);
    opts.onDelta("OK",{text:"OK"});
    return {text:"OK", toolCalls:[], usage:{input_tokens:10,output_tokens:2,cache_read_tokens:4,total_tokens:12}};
  };
  const provider = createMagpieProvider(async () => runtime, []);
  const loader = await provider.auth.loader(async () => poolLogin());
  const reply = await loader.fetch(loader.baseURL + "/chat/completions", {
    method: "POST", headers: { "content-type": "application/json", "x-magpie-session": "fixture-session" },
    body: JSON.stringify({ model: "gemini-fixture", messages: [{ role: "user", content: [
      { type: "text", text: "fixture" }, { type: "video_url", video_url: { url: "data:video/mp4;base64," + mp4.toString("base64") } },
    ] }] }),
  });
  assert.equal(reply.status, 200);
  assert.equal((await reply.json()).choices[0].message.content, "OK");
  await runtime.log.flush();
  const rows = runtime.log.query({ model: "gemini-fixture" }).items;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].account, "fixture");
  assert.equal(rows[0].output, 2);
  assert.ok(Number.isFinite(rows[0].ttftMs) && rows[0].ttftMs >= 0 && rows[0].ttftMs <= rows[0].latencyMs);
  const report = await (await request("logs/activity?days=1&account=fixture")).json();
  assert.equal(report.data.items[0].accountLabel,"fixture@example.invalid");
  assert.equal(report.data.summary.accounts[0].name,"fixture@example.invalid");
  assert.equal(report.data.summary.totals.ttftSamples,1);
  entry.provider.send = async (_request,_model,opts) => {
    opts.onDelta("replayed prefix");
    opts.onDelta("private thought",{text:"private thought",thought:true});
    return {text:"buffered without timing",toolCalls:[],usage:{}};
  };
  const buffered=await loader.fetch(loader.baseURL+"/chat/completions", {
    method:"POST",body:JSON.stringify({model:"gemini-fixture",messages:[{role:"user",content:"buffered"}]})
  });
  assert.equal(buffered.status,200);
  const latest=await (await request("logs/activity?days=1&until="+Date.now())).json();
  assert.equal(latest.data.summary.totals.requests,2);
  assert.equal(latest.data.summary.totals.ttftSamples,1);
  assert.equal(latest.data.items[0].ttftMs,null);
});
