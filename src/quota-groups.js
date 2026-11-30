'use strict';

// Classify quota group identities, never the member models in their descriptions.
function quotaGroupKind(group) {
  const id = String(group?.id || '').trim().toLowerCase();
  if (id === 'gemini' || id === 'gemini-robin') return id;
  if (['3p', 'claude', 'gpt', 'claude-gpt', 'claude_gpt'].includes(id)) return 'claude-gpt';
  const label = id + ' ' + String(group?.displayName || '').toLowerCase();
  if (label.includes('argon')) return 'retired-argon';
  if (/claude|gpt|(?:^|\s)3p(?:$|\s)/.test(label)) return 'claude-gpt';
  if (label.includes('gemini')) return 'gemini';
  return 'other';
}

function currentQuotaGroups(groups) {
  return (groups || []).filter(group => quotaGroupKind(group) !== 'retired-argon');
}

module.exports = { quotaGroupKind, currentQuotaGroups };
