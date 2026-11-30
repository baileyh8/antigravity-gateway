'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { LOW_QUOTA_REFRESH_MS } = require('../src/account-scheduling');
const { quotaReserveResponse } = require('../plugins/magpie/admission-response');

test('Magpie may recheck a local reserve after the polling interval without claiming a model reset', async () => {
  const response = quotaReserveResponse({ status: 429, code: 'quota_reserve_reached', message: 'Reserve reached' });
  assert.equal(response.status, 429);
  assert.equal(Number(response.headers.get('Retry-After')), Math.ceil(LOW_QUOTA_REFRESH_MS / 1000));
  const { error } = await response.json();
  assert.equal(error.code, 'quota_reserve_reached');
  assert.equal(error.error_source, 'gateway');
  assert.equal(error.resets_in_seconds, undefined);
  assert.equal(error.upstream_retry_after, undefined);
});

test('other upstream, authentication and model capacity errors keep their own handling', () => {
  for (const failure of [
    { status: 429, code: 'direct_upstream_error' },
    { status: 429, code: 'quota_reserve_reached', upstream429: {} },
    { status: 401 }, { status: 503 }
  ]) assert.equal(quotaReserveResponse(failure), null);
});
