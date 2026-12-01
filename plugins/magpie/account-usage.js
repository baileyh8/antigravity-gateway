'use strict';

const { quotaGroup, quotaWindow } = require('../../src/account-scheduling');
const { quotaGroupKind } = require('../../src/quota-groups');

const periods = {
  '5h': { label: '5 hours', seconds: 18_000 },
  weekly: { label: '7 days', seconds: 604_800 }
};

// Magpie polls this hook. It may read cached allowances, including for paused
// logins, but must never refresh credentials or issue model/usage requests.
async function accountUsage(pool, getAuth) {
  const login = await getAuth();
  const id = login?.metadata?.routingId;
  const entry = pool.entries.get(id);
  if (!entry) return { error: 'AGY 账号未关联', windows: [] };

  const user = entry.account.email;
  const snapshot = pool.quotaManager.getSchedulingSnapshot(id);
  if (!snapshot) return { user, error: '暂无有效额度快照', windows: [] };
  const windows = [];
  for (const group of snapshot.groups || []) {
    const kind = quotaGroupKind(group);
    if (kind !== 'gemini' && kind !== 'claude-gpt') continue;
    const poolName = kind === 'gemini' ? 'Gemini' : 'Claude/GPT';
    const models = Array.from(entry.supportedModels || []).filter(model => quotaGroup(snapshot, model) === group);
    for (const bucket of group.buckets || []) {
      const period = periods[quotaWindow(bucket)];
      const remaining = bucket.remainingFraction;
      if (!period || !Number.isFinite(remaining) || remaining < 0 || remaining > 1) continue;
      windows.push({
        // Magpie sorts and translates the period, then prepends the pool itself.
        name: period.label, pool: poolName, span: period.seconds,
        used: (1 - remaining) * 100,
        ...(Number.isFinite(Date.parse(bucket.resetTime)) ? { resetsAt: bucket.resetTime } : {}),
        // Without an explicit model list Magpie treats the limit as account-wide.
        ...(models.length ? { models } : { aside: true })
      });
    }
  }
  return { user, plan: snapshot.plan || '', windows,
    ...(windows.length ? {} : { error: '快照中没有可显示的额度窗口' }) };
}

module.exports = { accountUsage };
