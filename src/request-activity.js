'use strict';

const path = require('node:path');
const { reverseLines } = require('./log-reader');
const DAY = 86_400_000;
const HOUR = 3_600_000;
const SHANGHAI_OFFSET = 8 * HOUR;
const number = n => Number.isFinite(n) && n >= 0 ? n : 0;
const blank = () => ({ requests: 0, success: 0, input: 0, output: 0, cached: 0, tokens: 0, ttftSamples: 0, ttftSumMs: 0 });

function add(bucket, row, ok) {
  bucket.requests++;
  if (ok) bucket.success++;
  // AGY's stored output excludes thinking; Magpie's completion count includes it.
  const input = number(row.input), output = number(row.output) + number(row.thinking);
  bucket.input += input;
  bucket.output += output;
  bucket.tokens += number(row.total) || input + output;
  bucket.cached += number(row.cached);
  if (Number.isFinite(row.ttftMs) && row.ttftMs >= 0) {
    bucket.ttftSamples++;
    bucket.ttftSumMs += row.ttftMs;
  }
}

function group(groups, id) {
  const key = groups.has(id) || groups.size < 256 ? id : '';
  if (!groups.has(key)) groups.set(key, blank());
  return groups.get(key);
}

// Runs only in RequestLog's bounded worker. Scan persisted rows, never load a
// multi-day set of request bodies into memory. A subsequent page reuses totals.
function activity(log, { days, account, failuresOnly, page, size, until, pageOnly }) {
  const end = Math.min(until, log.now());
  const midnight = Math.floor((end + SHANGHAI_OFFSET) / DAY) * DAY - SHANGHAI_OFFSET;
  const start = midnight - (days - 1) * DAY;
  const step = days === 1 ? HOUR : DAY;
  const totals = blank(), failures = blank(), models = new Map(), accounts = new Map();
  const trend = Array.from({length:1 + Math.floor((end - start) / step)}, (_, i) => ({
    at:start + i * step, ...blank()
  }));
  const first = (page - 1) * size, items = [];
  let matches = 0;
  // Filenames use the writer's local timezone, while the report uses Shanghai.
  function fileDay(ts) {
    const d = new Date(ts), pad = n => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + pad(d.getMonth()+1) + '-' + pad(d.getDate());
  }
  const lower = fileDay(start), upper = fileDay(end);
  scan: for (const file of log.files().reverse()) {
    const day = file.slice(0,10);
    if (day < lower) break;
    if (day > upper) continue;
    for (const line of reverseLines(path.join(log.directory,file), Infinity)) {
      let row;
      try { row=JSON.parse(line); } catch { continue; }
      if (!Number.isFinite(row?.ts) || row.ts < start || row.ts + number(row.latencyMs) > end || (account && row.account !== account)) continue;
      const ok=row.status >= 200 && row.status < 300;
      if (!pageOnly) {
        add(totals,row,ok);
        add(trend[Math.floor((row.ts-start)/step)],row,ok);
        add(group(models,row.model || ''),row,ok);
        add(group(accounts,row.account || ''),row,ok);
        if (!ok) add(failures,row,false);
      }
      if (failuresOnly && ok) continue;
      if (matches++ >= first && items.length < size) items.push(row);
      if (pageOnly && items.length === size) break scan;
    }
  }
  if (pageOnly) return { items };
  const groups = map => Array.from(map, ([id, value]) => ({id,...value})).sort((a,b)=>b.tokens-a.tokens);
  return {items, summary:{until:end,from:start, totals,failures,trend,models:groups(models),accounts:groups(accounts)}};
}

module.exports = { activity };
