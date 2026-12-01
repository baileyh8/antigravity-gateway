'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const { atomicWrite, object, stateError } = require('./json-snapshot');

const dimensions = { hourly: 0, hourlyByModel: 1, hourlyByAccount: 1, hourlyByAccountModel: 2 };
const dayPattern = /^\d{4}-\d{2}-\d{2}$/;
const hashPattern = /^[0-9a-f]{64}$/;
const hourPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:00:00\.000Z$/;

const emptyCounters = Object.freeze({
  clientRequests: 0, upstreamCalls: 0, successfulUpstreamCalls: 0, failedUpstreamCalls: 0,
  inputTokens: 0, outputTokens: 0, thinkingTokens: 0, cachedTokens: 0, totalTokens: 0
});
const counterNames = Object.keys(emptyCounters);

function counters(value, depth, legacy) {
  if (!object(value)) return false;
  if (depth > 0) return Object.values(value).every((item) => counters(item, depth - 1, legacy));
  const present = (key) => Object.hasOwn(value, key);
  const known = legacy ? counterNames.some(present) : counterNames.every(present);
  return known && Object.values(value).every((item) => Number.isFinite(item) && item >= 0);
}

function validHours(values, depth, day, legacy = false) {
  if (!object(values)) return false;
  return Object.entries(values).every(([hour, item]) => {
    const time = Date.parse(hour);
    return hourPattern.test(hour) && Number.isFinite(time) && new Date(time).toISOString() === hour
      && (!day || hour.startsWith(day)) && counters(item, depth, legacy);
  });
}

function validUsage(raw) {
  if (!object(raw) || ![2, 3].includes(raw.version)) return false;
  const legacy = raw.version === 2;
  if (!counters(raw.lifetime, 0, legacy)) return false;
  // Earlier v2 readers accepted absent breakdowns. Invalid values in present fields
  // still stop the migration so a damaged map cannot become an empty map.
  function validField(value, test) { return (legacy && value === undefined) || test(value); }
  const maps = [['byModel', 1], ['byAccount', 1], ['byAccountModel', 2]];
  if (!maps.every(([key, depth]) => validField(raw[key], (value) => counters(value, depth, legacy)))) return false;
  if (!validField(raw.dashboard, (value) => object(value)
    && validField(value.lifetime, (entry) => counters(entry, 0, legacy))
    && validField(value.hourly, (entry) => validHours(entry, 0, null, legacy)))) return false;
  if (legacy) return Object.entries(dimensions).every(([key, depth]) => validField(raw[key], (entry) => validHours(entry, depth, null, true)));
  return object(raw.days) && Object.entries(raw.days).every(([day, hash]) => dayPattern.test(day) && typeof hash === 'string' && hashPattern.test(hash));
}

function completeCounters(entry, depth) {
  if (!entry) return;
  if (depth === 0) {
    for (const name of counterNames) if (!Object.hasOwn(entry, name)) entry[name] = 0;
  } else {
    for (const value of Object.values(entry)) completeCounters(value, depth - 1);
  }
}

function digest(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

// The primary manifest is committed last. Current and previous manifests can thus
// reference different versions of a day while sharing every unchanged day.
class UsageHistory {
  constructor(directory, io) {
    this.directory = path.join(directory, 'days');
    this.fs = io;
    this.refs = {};
    this.stamps = new Map();
    this.dirty = new Set();
  }

  file(day, hash) { return path.join(this.directory, day + '.' + hash + '.json'); }

  stamp(file) {
    const stat = this.fs.statSync(file, { bigint: true });
    return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
  }

  mark(hour) { this.dirty.add(hour.slice(0, 10)); }

  load(raw) {
    if (raw.version === 2) {
      for (const [key, depth] of Object.entries(dimensions)) {
        for (const [hour, buckets] of Object.entries(raw[key] ?? {})) {
          completeCounters(buckets, depth);
          this.mark(hour);
        }
      }
      completeCounters(raw.lifetime, 0);
      completeCounters(raw.dashboard?.lifetime, 0);
      completeCounters(raw.dashboard?.hourly, 1);
      completeCounters(raw.byAccount, 1);
      completeCounters(raw.byModel, 1);
      completeCounters(raw.byAccountModel, 2);
      return;
    }
    this.refs = raw.days;
    for (const key of Object.keys(dimensions)) raw[key] = {};
    for (const [day, hash] of Object.entries(this.refs)) {
      const file = this.file(day, hash);
      const data = this.fs.readFileSync(file, 'utf8'); // A missing referenced day is a broken snapshot.
      if (digest(data) !== hash) throw stateError(file, 'usage day checksum mismatch');
      let parsed;
      try { parsed = JSON.parse(data); }
      catch { throw stateError(file, 'invalid daily JSON'); }
      if (!object(parsed)) throw stateError(file, 'invalid daily snapshot');
      for (const [key, depth] of Object.entries(dimensions)) {
        if (!validHours(parsed[key], depth, day)) throw stateError(file, 'invalid hourly data');
        Object.assign(raw[key], parsed[key]);
      }
      this.stamps.set(file, this.stamp(file));
    }
  }

  prepare(state) {
    for (const [file, stamp] of this.stamps) {
      if (this.stamp(file) !== stamp) throw stateError(file, 'usage day changed since it was loaded', 'store_changed');
    }
    const days = { ...this.refs };
    this.fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    for (const day of this.dirty) {
      const values = {};
      let empty = true;
      for (const key of Object.keys(dimensions)) {
        const hours = {};
        for (let i = 0; i < 24; i++) {
          const hour = day + 'T' + String(i).padStart(2, '0') + ':00:00.000Z';
          if (Object.hasOwn(state[key], hour)) { hours[hour] = state[key][hour]; empty = false; }
        }
        values[key] = hours;
      }
      if (empty) { delete days[day]; continue; }
      const text = JSON.stringify(values);
      const hash = digest(text);
      if (days[day] !== hash) {
        const file = this.file(day, hash);
        // An interrupted attempt or a previous version can already own this digest.
        let existing;
        try { existing = this.fs.readFileSync(file, 'utf8'); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        if (existing === undefined) atomicWrite(file, text, this.fs);
        else if (existing !== text) throw stateError(file, 'usage day checksum mismatch');
      }
      days[day] = hash;
    }
    // Finish operations that may fail before the caller commits the manifest.
    const stamps = new Map();
    for (const [day, hash] of Object.entries(days)) {
      const file = this.file(day, hash);
      stamps.set(file, this.stamps.get(file) ?? this.stamp(file));
    }
    return { days, stamps };
  }

  committed({ days, stamps }) {
    const retained = new Set();
    for (const refs of [this.refs, days]) for (const [day, hash] of Object.entries(refs)) retained.add(day + '.' + hash + '.json');
    this.refs = days;
    this.stamps = stamps;
    this.dirty.clear();
    // Garbage collection is best effort and never changes the commit result.
    try {
      for (const name of this.fs.readdirSync(this.directory)) {
        if (/^\d{4}-\d{2}-\d{2}\.[0-9a-f]{64}\.json$/.test(name) && !retained.has(name)) this.fs.unlinkSync(path.join(this.directory, name));
      }
    } catch { /* retry after the next successful save */ }
  }
}

module.exports = { UsageHistory, validUsage, counterNames, emptyCounters };
