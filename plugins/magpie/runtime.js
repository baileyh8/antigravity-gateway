"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { AccountStore } = require("../../src/account-store");
const { AccountPool } = require("../../src/account-pool");
const {
  ManagedAccountAuthProvider,
} = require("../../src/managed-account-auth");
const { DirectAntigravityProvider } = require("../../src/direct-provider");
const {
  AgyNativeTransport,
  resolveNativeBinary,
} = require("../../src/agy-native-transport");
const { AgySessionStore } = require("../../src/agy-session-state");
const { acquireDirectoryGuard } = require("../../src/agy-file-lease");
const { ProxyManager } = require("../../src/proxy-manager");
const { QuotaManager } = require("../../src/quota-manager");
const { UsageStore } = require("../../src/usage-store");
const {
  RequestLog,
  runRequestLog,
  requestContext,
} = require("../../src/request-log");
const { DiagnosticLog } = require("../../src/diagnostic-log");
const { AccountLabels } = require("../../src/account-labels");
const { ModelSettings } = require("../../src/model-settings");
const {
  SchemaWorkerPool,
  closeSchemaWorkers,
} = require("../../src/schema-contract");
const { createPoolDispatch } = require("./pool-dispatch");
const { requirePoolLogin } = require("./pool-identity");
const { hasMedia } = require("../../src/media-admission");
const { mediaAdmission } = require("./request-body");
const { MediaStore } = require("../../src/multimedia");

async function createRuntime(options = {}) {
  const configDir = path.resolve(
    options.dataDir || path.join(os.homedir(), ".config", "magpie-agy"),
  );
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const guard = await acquireDirectoryGuard(configDir);
  let usage, log, schemas, quota, pool;
  const transports = new Map();
  try {
    const nativeBinary = resolveNativeBinary({
      cacheDir: path.join(configDir, "native"),
    });
    const fetchImpl = (url, init = {}) => {
      const key = init.nativeProxy || "";
      if (!key)
        throw Object.assign(new Error("请先绑定账号出口"), {
          status: 503,
          code: "proxy_required",
        });
      let transport = transports.get(key);
      if (!transport) {
        transport = new AgyNativeTransport({
          binaryPath: nativeBinary,
          env: {
            ...process.env,
            HTTP_PROXY: key,
            HTTPS_PROXY: key,
            http_proxy: key,
            https_proxy: key,
            ALL_PROXY: key,
            all_proxy: key,
            NO_PROXY: "",
            no_proxy: "",
          },
        });
        transports.set(key, transport);
      }
      return transport.fetch(url, init);
    };
    const store = new AccountStore({ configDir });
    const proxies = new ProxyManager({ configDir, requireBinding: true, directoryGuard: guard });
    usage = new UsageStore({ configDir });
    log = new RequestLog({ configDir, retentionDays: 30 });
    const diagnostics = new DiagnosticLog({
      directory: path.join(configDir, "logs"),
    });
    const sessionStore = new AgySessionStore({
      directory: path.join(configDir, "state", "agy-sessions"),
      directoryGuard: guard,
    });
    const modelSettings = new ModelSettings({ configDir });
    const labels = new AccountLabels({ configDir });
    schemas = new SchemaWorkerPool();
    const media = new MediaStore({ directory: path.join(configDir, "media") });
    pool = new AccountPool({
      store,
      proxyManager: proxies,
      usageStore: usage,
      directoryGuard: guard,
      providerFactory: (account) => {
        const accountFetch = proxies.accountFetch(account.id, fetchImpl);
        return new DirectAntigravityProvider({
          fetchImpl: accountFetch,
          authFile: "",
          sessionStore,
          maxRetries: 0,
          localAuth: new ManagedAccountAuthProvider({
            account,
            store,
            fetchImpl: accountFetch,
            agyPath: options.agyPath || "",
          }),
          diagnosticReporter: (event, data) =>
            diagnostics.write(event, { ...data, accountId: account.id }),
        });
      },
    });
    quota = new QuotaManager({ configDir, accountPool: pool });
    pool.quotaManager = quota;
    const routing = createPoolDispatch(pool, proxies, modelSettings);
    const dispatch = routing.dispatch;
    routing.dispatch = async (
      getAuth,
      headers,
      normalized,
      model,
      opts = {},
    ) => {
      await requirePoolLogin(getAuth);
      if (modelSettings.isDisabled(model))
        throw Object.assign(new Error("模型已停用"), {
          status: 404,
          code: "model_disabled",
        });
      const row = log.createContext(
        {
          method: "POST",
          url: opts.imagePath || "/v1/chat/completions",
          headers: Object.fromEntries(new Headers(headers)),
          socket: {},
        },
        { name: "Magpie" },
      );
      if (Number.isFinite(opts.startedAt)) row.at = opts.startedAt;
      row.model = model;
      row.stream = normalized.stream === true;
      usage.recordClientRequest();
      return runRequestLog(row, async () => {
        let mediaLease;
        try {
          let upstreamRequest = normalized;
          if (!opts.imagePath) {
            const defaults = modelSettings.get(model);
            const withDefaults = {
              ...normalized,
              generationConfig: {
                ...normalized.generationConfig,
                ...(normalized.generationConfig?.temperature == null &&
                defaults.defaultTemperature != null
                  ? { temperature: defaults.defaultTemperature }
                  : {}),
                ...(normalized.generationConfig?.maxOutputTokens == null &&
                defaults.defaultMaxTokens != null
                  ? { maxOutputTokens: defaults.defaultMaxTokens }
                  : {}),
              },
            };
            upstreamRequest = withDefaults;
            if (hasMedia(withDefaults)) {
              mediaLease = await mediaAdmission.acquire(opts.signal);
              upstreamRequest = await media.resolveNormalized(withDefaults, {
                scope: "magpie", signal: opts.signal, reserveBytes: mediaLease.reserve,
              });
            }
          }
          const session = new Headers(headers).get("x-magpie-session") || "";
          const result = await dispatch(
            getAuth,
            headers,
            upstreamRequest,
            model,
            {
              ...opts,
              finalize: (raw) => {
                // Upstream tokens were consumed even if the client's contract
                // subsequently rejects this response.
                row.usage = raw.usage;
                return opts.finalize ? opts.finalize(raw) : raw;
              },
              sessionId: session,
              requestId: row.requestId,
              onDelta: (text, part) => {
                // The adapter buffers SSE for Magpie. Measure a real upstream text
                // part, excluding replay prefixes, thinking and tool calls.
                if (row.ttftMs == null && text && part?.text && !part.thought) {
                  row.ttftMs = Math.max(0, Date.now() - row.at);
                }
                return opts.onDelta?.(text, part);
              },
              onAccountSelected: ({ accountId }) => {
                row.account = accountId;
              },
            },
          );
          row.status = 200;
          return result;
        } catch (error) {
          row.status = opts.signal?.aborted ? 499 : error.status || 500;
          row.code = opts.signal?.aborted ? "request_aborted" : error.code || "plugin_error";
          throw error;
        } finally {
          mediaLease?.release();
          row.latencyMs = Date.now() - row.at;
          usage.recordRequestMetrics(row);
          log.record(row);
        }
      });
    };
    usage.onRecord = (event) => {
      const current = requestContext();
      if (current && event.accountId) current.account = event.accountId;
    };
    usage.start();
    quota.start();
    let closed = false;
    const runtime = {
      configDir,
      store,
      proxies,
      pool,
      quota,
      usage,
      log,
      diagnostics,
      schemas,
      modelSettings,
      labels,
      fetchImpl,
      routing,
      version: require("../../package.json").version,
      startedAt: new Date().toISOString(),
      async close() {
        if (closed) return;
        closed = true;
        process.removeListener("SIGTERM", terminate);
        process.removeListener("SIGINT", terminate);
        routing.close();
        quota.stop();
        for (const transport of transports.values()) transport.close();
        await quota.drain();
        await schemas.close();
        await closeSchemaWorkers();
        pool.stop();
        usage.stop();
        await log.stop();
        await proxies.close({ force: true });
        guard.close();
      },
    };
    const terminate = () => {
      void runtime.close().finally(() => process.exit(0));
    };
    process.once("SIGTERM", terminate);
    process.once("SIGINT", terminate);
    return runtime;
  } catch (error) {
    quota?.stop();
    usage?.stop();
    for (const transport of transports.values()) transport.close();
    await schemas?.close();
    await log?.stop();
    guard.close();
    throw error;
  }
}

module.exports = { createRuntime };
