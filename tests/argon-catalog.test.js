'use strict';

const { directory } = require('./helpers/gateway-environment');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const modelFile = path.join(directory, 'upstream-models.txt');
process.env.ANTIGRAVITY_GATEWAY_TRANSPORT = 'agy';
process.env.ANTIGRAVITY_CLI_PATH = process.execPath;
process.env.ANTIGRAVITY_CLI_PREFIX_ARGS = JSON.stringify([
  '-e', "process.stdout.write(require('node:fs').readFileSync(process.argv[1]))", modelFile
]);
delete process.env.ANTIGRAVITY_GATEWAY_API_KEY;
const { createServer, refreshClientModelCatalogs, codexCatalogPath, claudeConfigPath } = require('../antigravity-gateway');

test('successful discovery removes withdrawn Argon IDs from HTTP, Codex and Claude catalogs', async t => {
  const server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = 'http://127.0.0.1:' + server.address().port + '/v1/models?force=1';
  const sonar = 'gemini-4-hydrogen-sonar';
  const before = ['gemini-4-argon', 'gemini-4-argon-high', sonar];
  for (const expected of [before, [sonar]]) {
    fs.writeFileSync(modelFile, expected.join('\n'));
    const response = await fetch(url);
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).data.map(item => item.id), expected);
    await refreshClientModelCatalogs();
    const codex = JSON.parse(fs.readFileSync(codexCatalogPath(), 'utf8'));
    const claude = JSON.parse(fs.readFileSync(claudeConfigPath(), 'utf8'));
    assert.deepEqual(codex.models.map(item => item.slug), expected);
    assert.deepEqual(claude.modelPicker.options.map(item => item.model), expected);
  }
});
