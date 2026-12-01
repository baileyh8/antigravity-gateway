'use strict';

const { JsonSnapshot } = require('./json-snapshot');
const { UsageHistory, validUsage, counterNames, emptyCounters } = require('./usage-history');
const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');

const SAVE_INTERVAL_MS = 5 * 60_000;
const SUMMARY_INTERVAL_MS = 24 * 60 * 60_000;
const HOUR_MS = 60 * 60_000;

function zeroCounters() {
  return { ...emptyCounters };
}

function add(target, source) {
  for (const key of counterNames) target[key] = (Number(target[key]) || 0) + (Number(source[key]) || 0);
  return target;
}

function hourKey(timestamp) {
  return new Date(Math.floor(timestamp / HOUR_MS) * HOUR_MS).toISOString();
}

function normalizedState(raw = {}) {
  const now = Date.now();
  return {
    version: 2,
    lifetime: add(zeroCounters(), raw.lifetime || {}),
    hourly: raw.hourly && typeof raw.hourly === 'object' ? raw.hourly : {},
    byModel: raw.byModel && typeof raw.byModel === 'object' ? raw.byModel : {},
    byAccount: raw.byAccount && typeof raw.byAccount === 'object' ? raw.byAccount : {},
    hourlyByAccount: raw.hourlyByAccount && typeof raw.hourlyByAccount === 'object' ? raw.hourlyByAccount : {},
    hourlyByModel: raw.hourlyByModel && typeof raw.hourlyByModel === 'object' ? raw.hourlyByModel : {},
    hourlyByAccountModel: raw.hourlyByAccountModel && typeof raw.hourlyByAccountModel === 'object' ? raw.hourlyByAccountModel : {},
    byAccountModel: raw.byAccountModel && typeof raw.byAccountModel === 'object' ? raw.byAccountModel : {},
    dashboard: {
      lifetime: add(zeroCounters(), raw.dashboard?.lifetime || raw.lifetime || {}),
      hourly: raw.dashboard?.hourly && typeof raw.dashboard.hourly === 'object' ? raw.dashboard.hourly : {},
      lifetimeUpdatedAt: raw.dashboard?.lifetimeUpdatedAt || new Date(now).toISOString(),
      hourlyUpdatedAt: raw.dashboard?.hourlyUpdatedAt || new Date(now).toISOString()
    },
    savedAt: raw.savedAt || ''
  };
}

class UsageStore {
  constructor({ configDir, fsImpl = fs, now = () => Date.now(), onSaveError = () => {} } = {}) {
    if (!configDir) throw new Error('UsageStore requires configDir');
    this.fs = fsImpl;
    this.now = now;
    this.directory = path.join(configDir, 'usage');
    this.file = path.join(this.directory, 'usage-state.json');
    this.snapshot = new JsonSnapshot(this.file, fsImpl);
    this.history = new UsageHistory(this.directory, fsImpl);
    this.state = this.load();
    this.dirty = false;
    this.timer = null;
    this.onSaveError = onSaveError;
    this.lastSaveDurationMs = null;
    this.saveFailures = 0;
    this.nextSaveAt = 0;
    this.lastSaveError = null;
    this.refreshDashboard(true);
  }

  load() {
    const stored = this.snapshot.read(validUsage, null);
    if (!stored) return normalizedState();
    this.history.load(stored);
    return normalizedState(stored);
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), SAVE_INTERVAL_MS);
    this.timer.unref?.();
  }

  stop({ flush = true } = {}) {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (flush && this.dirty) return this.safeSave();
    return true;
  }

  recordClientRequest() {
    this.state.lifetime.clientRequests += 1;
    const bucket = this.bucket();
    bucket.clientRequests += 1;
    this.dirty = true;
    try { this.onClientRequest?.(); } catch { /* usage attribution must not affect requests */ }
  }

  recordUpstream({ usage = {}, model = '', accountId = '', success = true, count = true } = {}) {
    const values = {
      upstreamCalls: count ? 1 : 0,
      successfulUpstreamCalls: count && success ? 1 : 0,
      failedUpstreamCalls: count && !success ? 1 : 0,
      inputTokens: Math.max(0, Number(usage.input_tokens) || 0),
      outputTokens: Math.max(0, Number(usage.output_tokens) || 0),
      thinkingTokens: Math.max(0, Number(usage.thinking_tokens) || 0),
      cachedTokens: Math.max(0, Number(usage.cache_read_tokens) || 0),
      totalTokens: Math.max(0, Number(usage.total_tokens) || 0)
    };
    if (!values.totalTokens) values.totalTokens = values.inputTokens + values.outputTokens + values.thinkingTokens;
    add(this.state.lifetime, values);
    const hour = hourKey(this.now());
    this.history.mark(hour);
    add((this.state.hourly[hour] ||= zeroCounters()), values);
    if (model) add((this.state.byModel[model] ||= zeroCounters()), values);
    if (accountId) add((this.state.byAccount[accountId] ||= zeroCounters()), values);
    if (accountId) {
      const accounts = (this.state.hourlyByAccount[hour] ||= {});
      add((accounts[accountId] ||= zeroCounters()), values);
    }
    if (model) {
      const models = (this.state.hourlyByModel[hour] ||= {});
      add((models[model] ||= zeroCounters()), values);
    }
    if (accountId && model) {
      const models = (this.state.byAccountModel[accountId] ||= {});
      add((models[model] ||= zeroCounters()), values);
      const accountModels = (this.state.hourlyByAccountModel[hour] ||= {});
      const hourlyModels = (accountModels[accountId] ||= {});
      add((hourlyModels[model] ||= zeroCounters()), values);
    }
    this.dirty = true;
    try { this.onRecord?.({ usage, model, accountId, success, count }); } catch { /* usage attribution must not affect requests */ }
  }

  recordRequestMetrics(entry) {
    const hour = hourKey(this.now());
    this.history.mark(hour);
    for (const [collection, id] of [[this.state.hourlyByModel, entry.model], [this.state.hourlyByAccount, entry.account]]) {
      if (!id) continue;
      const groups = (collection[hour] ||= {});
      const bucket = (groups[id] ||= zeroCounters());
      bucket.requestSamples = (Number(bucket.requestSamples) || 0) + 1;
      bucket.latencyMs = (Number(bucket.latencyMs) || 0) + Math.max(0, Number(entry.latencyMs) || 0);
    }
    this.dirty = true;
  }

  bucket() {
    const key = hourKey(this.now());
    this.history.mark(key);
    return (this.state.hourly[key] ||= zeroCounters());
  }

  refreshDashboard(force = false) {
    const now = this.now();
    const lifetimeAt = Date.parse(this.state.dashboard.lifetimeUpdatedAt) || 0;
    const hourlyAt = Date.parse(this.state.dashboard.hourlyUpdatedAt) || 0;
    if ((force && !this.state.dashboard.lifetimeUpdatedAt) || now - lifetimeAt >= SUMMARY_INTERVAL_MS) {
      this.state.dashboard.lifetime = { ...this.state.lifetime };
      this.state.dashboard.lifetimeUpdatedAt = new Date(now).toISOString();
      this.dirty = true;
    }
    if ((force && !Object.keys(this.state.dashboard.hourly).length) || hourKey(now) !== hourKey(hourlyAt)) {
      this.state.dashboard.hourly = this.last24Hours(this.state.hourly);
      this.state.dashboard.hourlyUpdatedAt = new Date(now).toISOString();
      this.dirty = true;
    }
    this.prune();
  }

  last24Hours(source = this.state.hourly) {
    const output = {};
    const end = Math.floor(this.now() / HOUR_MS) * HOUR_MS;
    for (let index = 23; index >= 0; index -= 1) {
      const key = hourKey(end - index * HOUR_MS);
      output[key] = add(zeroCounters(), source[key] || {});
    }
    return output;
  }

  prune() {
    const cutoff = this.now() - 31 * 24 * HOUR_MS;
    for (const collection of [this.state.hourly, this.state.hourlyByAccount, this.state.hourlyByModel, this.state.hourlyByAccountModel]) {
      for (const key of Object.keys(collection)) {
        if (Date.parse(key) >= cutoff) continue;
        delete collection[key];
        this.history.mark(key);
        this.dirty = true;
      }
    }
  }

  tick() {
    this.refreshDashboard();
    if (this.dirty && this.now() >= this.nextSaveAt) this.safeSave();
  }

  safeSave() {
    try {
      this.save();
      this.saveFailures = 0; this.nextSaveAt = 0; this.lastSaveError = null;
      return true;
    } catch (error) {
      this.dirty = true;
      this.saveFailures += 1;
      this.nextSaveAt = this.now() + Math.min(30 * 60_000, SAVE_INTERVAL_MS * 2 ** Math.min(3, this.saveFailures - 1));
      this.lastSaveError = { code: error.code || 'save_failed', at: new Date(this.now()).toISOString() };
      try { this.onSaveError(this.lastSaveError); } catch { /* reporting must not crash the timer */ }
      return false;
    }
  }

  save() {
    const started = performance.now();
    this.snapshot.assertCurrent();
    const next = this.history.prepare(this.state);
    const { lifetime, byModel, byAccount, byAccountModel, dashboard } = this.state;
    const savedAt = new Date(this.now()).toISOString();
    this.snapshot.write({ version: 3, lifetime, byModel, byAccount, byAccountModel, dashboard, days: next.days, savedAt });
    this.state.savedAt = savedAt;
    this.history.committed(next);
    this.lastSaveDurationMs = performance.now() - started;
    this.lastSaveError = null;
    this.dirty = false;
  }

  summary({ live = false, detailed = false } = {}) {
    const lifetime = live ? this.state.lifetime : this.state.dashboard.lifetime;
    const hourly = live ? this.last24Hours() : this.state.dashboard.hourly;
    return {
      lifetime: { ...lifetime },
      hourly: Object.entries(hourly).map(([at, values]) => ({ at, ...values })),
      lifetimeUpdatedAt: this.state.dashboard.lifetimeUpdatedAt,
      hourlyUpdatedAt: this.state.dashboard.hourlyUpdatedAt,
      savedAt: this.state.savedAt,
      persistence: {
        lastSavedAt: this.state.savedAt || null,
        lastSaveDurationMs: this.lastSaveDurationMs,
        lastError: this.lastSaveError && { ...this.lastSaveError }
      },
      byModel: live ? this.state.byModel : undefined,
      byAccount: live ? this.state.byAccount : undefined,
      ...(detailed ? {
        history: Object.entries(this.state.hourly).map(([at, values]) => ({ at, ...add(zeroCounters(), values) })),
        hourlyByAccount: this.state.hourlyByAccount,
        hourlyByModel: this.state.hourlyByModel,
        hourlyByAccountModel: this.state.hourlyByAccountModel,
        byAccountModel: this.state.byAccountModel
      } : {})
    };
  }
}

module.exports = { HOUR_MS, SAVE_INTERVAL_MS, SUMMARY_INTERVAL_MS, UsageStore, hourKey, zeroCounters };
