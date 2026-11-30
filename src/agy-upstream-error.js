'use strict';

function upstreamError(body) {
  try {
    const parsed = JSON.parse(String(body || '{}'));
    return parsed?.error || parsed?.response?.error;
  } catch { return null; }
}

const ACCOUNT_RATE_LIMIT_REASONS = new Set(['QUOTA_EXHAUSTED', 'RATE_LIMIT_EXCEEDED', 'CONCURRENT_REQUESTS_EXCEEDED']);

function hasAccountRateLimitEvidence(error) {
  return Array.isArray(error?.details) && error.details.some(detail => {
    if (detail?.['@type'] === 'type.googleapis.com/google.rpc.ErrorInfo') {
      return ACCOUNT_RATE_LIMIT_REASONS.has(detail.reason);
    }
    return detail?.['@type'] === 'type.googleapis.com/google.rpc.QuotaFailure'
      && Array.isArray(detail.violations)
      && detail.violations.some(violation => ['subject', 'description', 'quotaMetric', 'quotaId']
        .some(field => typeof violation?.[field] === 'string' && violation[field].trim()));
  });
}

function safeRetryAfter(raw) {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (/^\d{1,9}(?:\.\d{1,6})?$/.test(value)) return value;
  if (!/^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(value)) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toUTCString() === value ? value : null;
}

function isDirectUpstream503(error) {
  return error?.status === 503 && error.code === 'direct_upstream_error';
}

function hasPrivateUpstreamDetails(error) {
  return Boolean(error.upstream429 || error.upstream503 || isDirectUpstream503(error));
}

function publicUpstreamMessage(error) {
  if ((error?.status === 429 && error.upstream429) || isDirectUpstream503(error)) {
    return 'Antigravity 上游请求失败。';
  }
  return error?.message;
}

function isModelCapacityFailure(status, body) {
  const error = upstreamError(body);
  return status === 503 && error?.status === 'UNAVAILABLE'
    && Array.isArray(error.details) && error.details.some(detail =>
      detail?.['@type'] === 'type.googleapis.com/google.rpc.ErrorInfo'
      && detail.reason === 'MODEL_CAPACITY_EXHAUSTED');
}

function isUnspecifiedResourceExhaustion(status, body) {
  const error = upstreamError(body);
  return status === 429 && error?.status === 'RESOURCE_EXHAUSTED'
    && (error.details == null || (Array.isArray(error.details) && error.details.length === 0));
}

// Observed daily endpoint: explicit model-capacity 503; fallback endpoint:
// generic 429 without quota details. The latter must not erase the former.
// Concrete quota/auth/request errors and successful fallback remain authoritative.
function selectGenerationFailure(last, capacity) {
  return capacity && isUnspecifiedResourceExhaustion(last?.status, last?.diagnostic)
    ? capacity : last;
}

module.exports = { upstreamError, safeRetryAfter, hasPrivateUpstreamDetails, publicUpstreamMessage,
  hasAccountRateLimitEvidence, isModelCapacityFailure, isUnspecifiedResourceExhaustion, selectGenerationFailure };
