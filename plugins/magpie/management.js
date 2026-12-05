"use strict";
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { isIP } = require("node:net");
const { handleAdminRequest, safeEqual } = require("../../src/admin-api");
const { AccountNotes } = require("./account-notes");
const { inputCapabilities } = require("./account-models");
const { CAPTURED_IMAGE_MODEL } = require("../../src/image-model-config");
const { grantedImage } = require("./image-route");

// Read what the fixed-exit discovery cache already knows. A dashboard view must
// not probe Google, and one account's larger limit must not represent the pool.
function modelInventory(runtime) {
  const models = new Map();
  for (const entry of runtime.pool.entries.values()) {
    if (entry.account.enabled === false || !runtime.pool.isAccountHealthy(entry) ||
        !runtime.proxies.boundProxy(entry.account.id)) continue;
    for (const id of entry.supportedModels || []) {
      if (id === CAPTURED_IMAGE_MODEL && !grantedImage(entry)) continue;
      const info = entry.provider.modelInfo?.(id) || {};
      const kind = id === CAPTURED_IMAGE_MODEL ? "image" : "chat";
      const item = models.get(id) || { id, kind, images: true, video: true };
      const input = kind === "image" ? { image: true, video: false } : inputCapabilities(info);
      item.images &&= input.image;
      item.video &&= input.video;
      for (const [field, limit] of [["contextWindow", info.maxTokens], ["maxOutputTokens", info.maxOutputTokens]]) {
        if (Number.isFinite(limit) && limit > 0) item[field] = Math.min(item[field] || limit, limit);
      }
      models.set(id, item);
    }
  }
  return Array.from(models.values(), item => {
    const overrides = runtime.modelSettings.get(item.id);
    return { ...item, ...overrides, enabled: overrides.enabled !== false,
      overrides, inputTypes: ["文本", ...(item.images ? ["图片"] : []), ...(item.video ? ["视频"] : [])] };
  }).sort((a,b) => a.id.localeCompare(b.id));
}

const UI_FILES = new Map(
  ["console", "manage-pages", "metrics-pages"].flatMap(name => [
    ["/" + name + ".js", "text/javascript; charset=utf-8"],
    ["/" + name + ".css", "text/css; charset=utf-8"],
  ])
);

async function startManagement(runtime, { port = 19879 } = {}) {
  if (runtime.management) return runtime.management;
  const token = crypto.randomBytes(32).toString("hex");
  const deps = {
    token,
    version: runtime.version,
    startedAt: runtime.startedAt,
    transport: "embedded-direct",
    accountPool: runtime.pool,
    accountStore: runtime.store,
    quotaManager: runtime.quota,
    usageStore: runtime.usage,
    requestLog: runtime.log,
    diagnosticLog: runtime.diagnostics,
    accountLabels: runtime.labels,
    accountNotes: new AccountNotes(runtime.configDir),
    modelSettings: runtime.modelSettings,
    proxyManager: runtime.proxies,
    listModels: (force) =>
      runtime.pool.entries.size
        ? runtime.pool.listModels(undefined, { force })
        : [],
    modelInfo: (id) => {
      const info =
        [...runtime.pool.entries.values()]
          .map((row) => row.provider.modelInfo?.(id))
          .find(Boolean) || {};
      return {
        display_name: info.displayName,
        context_window: info.maxTokens,
        max_output_tokens: info.maxOutputTokens,
      };
    },
    concurrency: () => ({
      requests: runtime.pool.admission.snapshot(),
      memory: process.memoryUsage(),
    }),
    modelDiscovery: () => ({ stale: false }),
  };
  const publicIpChecks = new WeakMap();
  const server = http.createServer(async (req, res) => {
    try {
      const expectedHost = "127.0.0.1:" + server.address().port;
      if (req.headers.host !== expectedHost) {
        res.writeHead(403).end();
        return;
      }
      const url = new URL(req.url, "http://" + expectedHost);
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Referrer-Policy", "no-referrer");
      res.setHeader("X-Content-Type-Options", "nosniff");
      if (req.method === "OPTIONS") {
        if (req.headers.origin !== "null") {
          res.writeHead(403).end();
          return;
        }
        res
          .writeHead(204, {
            "Access-Control-Allow-Origin": "null",
            "Access-Control-Allow-Headers": "content-type,x-agy-admin-token",
            "Access-Control-Allow-Methods": "GET,POST,PUT,PATCH,DELETE",
          })
          .end();
        return;
      }
      if (req.method === "GET" && url.pathname === "/") {
        const html = fs.readFileSync(
          path.join(__dirname, "ui", "index.html"),
          "utf8",
        );
        // No CORS on bootstrap. An unrelated website cannot read this token.
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(html.replace("__AGY_TOKEN__", token));
        return;
      }
      const asset = UI_FILES.get(url.pathname);
      if (asset && req.method === "GET") {
        // Module scripts requested by Magpie's sandbox have an opaque origin.
        // These files contain UI code only. Bootstrap and API tokens are never assets.
        if (req.headers.origin === "null") res.setHeader("Access-Control-Allow-Origin", "null");
        res.writeHead(200, { "Content-Type": asset });
        res.end(fs.readFileSync(path.join(__dirname, "ui", url.pathname.slice(1))));
        return;
      }
      if (!safeEqual(req.headers["x-agy-admin-token"], token)) {
        res.writeHead(401).end();
        return;
      }
      if (
        req.headers.origin &&
        req.headers.origin !== "null" &&
        req.headers.origin !== "http://" + expectedHost
      ) {
        res.writeHead(403).end();
        return;
      }
      res.setHeader(
        "Access-Control-Allow-Origin",
        req.headers.origin || "null",
      );
      if (
        url.pathname === "/_admin/v1/accounts/import" &&
        req.method === "POST"
      ) {
        let size = 0;
        const chunks = [];
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 65536) throw new Error("账号文件超过 64 KB");
          chunks.push(chunk);
        }
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const proxy = runtime.proxies.state.proxies.find(
          (p) => p.id === body.proxyId,
        );
        if (!proxy) throw new Error("请指定已有出口 ID");
        const saved = runtime.store.save(body.account, { newGrant: true, proxyId: proxy.id });
        runtime.pool.reload();
        res
          .writeHead(200, { "Content-Type": "application/json" })
          .end(
            JSON.stringify({
              ok: true,
              data: { id: saved.id, email: saved.email },
            }),
          );
        return;
      }
      if (
        url.pathname === "/_admin/v1/accounts/refresh" &&
        req.method === "POST"
      ) {
        await runtime.quota.refresh();
        res
          .writeHead(200, { "Content-Type": "application/json" })
          .end(JSON.stringify({ ok: true, data: { refreshed: true } }));
        return;
      }
      if (req.method === "GET" && url.pathname === "/_admin/v1/plugin/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, data: { items: modelInventory(runtime) } }));
        return;
      }
      if (req.method === "GET" && url.pathname === "/_admin/v1/plugin/proxies") {
        const snapshot = runtime.proxies.snapshot();
        const checks = new Map(runtime.proxies.state.proxies.map(p => [p.id, publicIpChecks.get(p)]));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, data: { ...snapshot, proxies: snapshot.proxies.map(p =>
          ({ ...p, publicIpCheck: checks.get(p.id) || null })) } }));
        return;
      }
      const ipCheck = /^\/_admin\/v1\/plugin\/proxies\/([a-zA-Z0-9_-]+)\/ip$/.exec(url.pathname);
      if (ipCheck && req.method === "POST") {
        const proxy = runtime.proxies.state.proxies.find(p => p.id === ipCheck[1]);
        if (!proxy) {
          res.writeHead(404).end(JSON.stringify({ok:false, error:{message:"出口已删除"}}));
          return;
        }
        const response = await runtime.proxies.via(proxy, "https://api64.ipify.org", {
          signal: AbortSignal.timeout(8000), redirect: "error" });
        let ip = "";
        if (!response.ok) { await response.body?.cancel(); throw Error("ip probe failed"); }
        for await (const chunk of response.body) {
          if (ip.length + chunk.length > 64) throw Error("unexpected public IP response");
          ip += Buffer.from(chunk).toString("ascii");
        }
        ip = ip.trim();
        if (!isIP(ip)) throw Error("invalid public IP response");
        const result = {ip, checkedAt:new Date().toISOString()};
        publicIpChecks.set(proxy, result);
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ok:true,data:result}));
        return;
      }
      // Key authorization and OAuth UI are owned by Magpie. Core management is shared.
      if (
        url.pathname.startsWith("/_admin/v1/keys") ||
        url.pathname.includes("/oauth/")
      ) {
        res.writeHead(404).end();
        return;
      }
      await handleAdminRequest({
        req,
        res,
        route: url.pathname,
        requestUrl: url,
        deps,
      });
    } catch (error) {
      if (!res.headersSent)
        res.writeHead(error.status || 400, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: false,
          error: { message: "操作失败，请检查输入和账号状态" },
        }),
      );
    }
  });
  if (
    !Number.isInteger(Number(port)) ||
    Number(port) < 1024 ||
    Number(port) > 65535
  )
    throw new Error("AGY 管理端口须为 1024–65535");
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(Number(port), "127.0.0.1", resolve);
  });
  server.unref();
  runtime.management = server;
  const close = runtime.close;
  runtime.close = async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await close();
  };
  return server;
}
module.exports = { startManagement };
