'use strict';

const { LOW_QUOTA_REFRESH_MS } = require('../../src/account-scheduling');
const { clientError } = require('../../src/client-error');

// The host may hold a quota rejection for 15 minutes without a time hint.
// This delay allows a new local reading. It is not an upstream reset time.
function quotaReserveResponse(error) {
  if (error?.status !== 429 || error.code !== 'quota_reserve_reached' || error.upstream429) return null;
  return Response.json({ error: clientError(error) }, {
    status: 429,
    headers: { 'Retry-After': String(Math.ceil(LOW_QUOTA_REFRESH_MS / 1000)) }
  });
}

module.exports = { quotaReserveResponse };
