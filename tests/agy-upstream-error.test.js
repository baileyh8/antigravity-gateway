'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { hasAccountRateLimitEvidence, isModelCapacityFailure, selectGenerationFailure } = require('../src/agy-upstream-error');
const { clientError } = require('../src/client-error');
const { errorCategory } = require('../src/account-pool');
const { DirectProviderError } = require('../src/direct-provider');
const { errorDetails } = require('../src/diagnostic-log');
const capturedCapacity = require('./fixtures/agy-capacity-error-20261118.json');
const capacity = { status: 503, diagnostic: JSON.stringify(capturedCapacity) };
const generic = { status: 429, diagnostic: JSON.stringify({ error: {
  code: 429, message: 'Resource has been exhausted (e.g. check quota).', status: 'RESOURCE_EXHAUSTED'
} }) };

test('observed capacity evidence survives a fallback endpoint generic 429', () => {
  assert.equal(isModelCapacityFailure(503, capacity.diagnostic), true);
  assert.equal(selectGenerationFailure(generic, capacity), capacity);
  assert.equal(selectGenerationFailure(generic), generic);
  assert.equal(selectGenerationFailure(capacity, capacity), capacity);
});

test('explicit quota, auth, request and transport errors are not replaced by capacity', () => {
  const explicit = { status: 429, diagnostic: JSON.stringify({ error: {
    status: 'RESOURCE_EXHAUSTED', details: [{ '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ description: 'quota exceeded' }] }]
  } }) };
  for (const failure of [explicit, { status: 401 }, { status: 400 }, { error: new Error('connection failed') },
    { status: 429, diagnostic: 'not JSON' }, { status: 429, diagnostic: '{"error":{"status":"OTHER"}}' }]) {
    assert.equal(selectGenerationFailure(failure, capacity), failure);
  }
  assert.equal(isModelCapacityFailure(429, capacity.diagnostic), false);
  assert.equal(isModelCapacityFailure(503, '{}'), false);
});

test('captured capacity response is model-scoped, not account or quota depletion', () => {
  const error = { status: 503, code: 'direct_upstream_error',
    message: capturedCapacity.error.message, details: capacity.diagnostic };
  assert.equal(errorCategory(error), 'capacity');
  assert.deepEqual(clientError(error), {
    type: 'overloaded_error', code: 'model_capacity_exhausted', message: 'Antigravity 上游请求失败。',
    gateway_code: 'direct_upstream_error', upstream_status: 'UNAVAILABLE', upstream_reason: 'MODEL_CAPACITY_EXHAUSTED'
  });
  assert.equal(clientError({ status: 429, code: 'direct_upstream_error',
    upstream429: { httpStatus: 429, rpcStatus: 'RESOURCE_EXHAUSTED', details: [] } }).code, 'resource_exhausted');
});

test('direct 503 diagnostics omit provider content even if the error is mapped to 400', () => {
  const details = 'PRIVATE_CONTEXT_METADATA';
  const message = 'prompt is too long PRIVATE_CONTEXT_MESSAGE';
  const remapped = new DirectProviderError(message, { code: 'direct_upstream_error', status: 503, details });
  assert.equal(remapped.status, 400);
  assert.equal(remapped.code, 'context_length_exceeded');
  assert.equal(errorDetails(remapped).details, '');
  assert.doesNotMatch(JSON.stringify(errorDetails(remapped)), /PRIVATE_CONTEXT_/);
  assert.equal(errorDetails(new DirectProviderError('Synthetic 400', {
    code: 'direct_upstream_error', status: 400, details
  })).details, details);
});

test('only direct structured limit evidence permits account cooldown on generation 429', () => {
  const errorInfo = reason => ({ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason });
  const quotaFailure = violations => ({ '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations });
  for (const detail of [errorInfo('RATE_LIMIT_EXCEEDED'), errorInfo('QUOTA_EXHAUSTED'),
    errorInfo('CONCURRENT_REQUESTS_EXCEEDED'), quotaFailure([{ quotaId: 'fixture-limit' }])]) {
    assert.equal(hasAccountRateLimitEvidence({ details: [detail] }), true);
  }
  for (const detail of [errorInfo('MODEL_CAPACITY_EXHAUSTED'), errorInfo('RESOURCE_EXHAUSTED'),
    errorInfo('UNRECOGNIZED'), quotaFailure([]), quotaFailure([{ subject: ' ' }]),
    { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '5s' },
    { reason: 'RATE_LIMIT_EXCEEDED' }, { errorInfo: errorInfo('QUOTA_EXHAUSTED') }]) {
    assert.equal(hasAccountRateLimitEvidence({ message: 'Rate limit exceeded', details: [detail] }), false);
  }
});
