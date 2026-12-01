#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const { acquireDirectoryGuard } = require('./agy-file-lease');
const { AccountStore } = require('./account-store');
const { ProxyManager } = require('./proxy-manager');

async function run([configDir, ...extra]) {
  if (!configDir || extra.length || !fs.statSync(configDir).isDirectory()) {
    throw Error('Usage: node src/recover-account-binding.js EXISTING_DATA_DIRECTORY');
  }
  const guard = await acquireDirectoryGuard(configDir);
  try {
    const proxies = new ProxyManager({ configDir, directoryGuard: guard });
    const pending = Boolean(proxies.state.pendingBinding);
    new AccountStore({ configDir }).attachProxyManager(proxies);
    console.log(pending ? 'Account binding recovered. Proxy format v1 is ready.' : 'No pending account binding.');
  } finally {
    guard.close();
  }
}

if (require.main === module) run(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
