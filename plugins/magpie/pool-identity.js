"use strict";

const POOL_ID = "agy-account-pool";
const POOL_NAME = "AGY 账号池";

// A native Magpie login reference, never a Google credential. Legacy account
// references remain quota-only; upgrading does not widen an existing Key.
function isPoolLogin(auth) {
  return auth?.metadata?.kind === "pool" && auth.metadata.routingId === POOL_ID;
}

function poolLogin() {
  return { type: "success", key: "agy-reference-" + POOL_ID,
    metadata: { email: POOL_NAME, kind: "pool", routingId: POOL_ID } };
}

module.exports = { POOL_ID, POOL_NAME, isPoolLogin, poolLogin };
