"use strict";

const POOL_ID = "agy-account-pool";
const POOL_NAME = "AGY 账号池";

// A native Magpie login reference, never a Google credential. Legacy account
// references remain quota-only; upgrading does not widen an existing Key.
function isPoolLogin(auth) {
  return auth?.metadata?.kind === "pool" && auth.metadata.routingId === POOL_ID;
}

async function requirePoolLogin(getAuth) {
  if (!isPoolLogin(await getAuth())) throw Object.assign(
    new Error("此登录仅用于显示额度；请在 Magpie 启用并授权 AGY 账号池入口"),
    { status: 403, code: "quota_identity_only" });
}

function poolLogin() {
  return { type: "success", key: "agy-reference-" + POOL_ID,
    metadata: { email: POOL_NAME, kind: "pool", routingId: POOL_ID } };
}

module.exports = { POOL_ID, POOL_NAME, isPoolLogin, poolLogin, requirePoolLogin };
