"use strict";
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { handleAdminRequest, safeEqual } = require("../../src/admin-api");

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
        const saved = runtime.store.save(body.account, { newGrant: true });
        runtime.proxies.bind(saved.id, proxy.id);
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
    } catch {
      if (!res.headersSent)
        res.writeHead(400, { "Content-Type": "application/json" });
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
