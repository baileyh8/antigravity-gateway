'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const file = path.join(__dirname, '../lib/quota.ts');
const source = fs.readFileSync(file, 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
const exportsObject = {};
new Function('exports', 'require', compiled)(exportsObject, require('node:module').createRequire(file));
const { quotaKind, quotaMatrix, lowestByKind, lowestOverall, poolSummary, currentQuotaGroups } = exportsObject;

test('shared Gemini buckets stay Gemini when their description lists Argon and Hydrogen', () => {
  const account = { quota: { groups: [{ id: 'gemini', displayName: 'Gemini Models',
    description: 'Models within this group: Gemini 4 Carbon, Gemini 4 Argon, Gemini 4 Hydrogen, Gemini 3.8 Flash',
    buckets: [{ id: 'gemini-5h', window: '5h', remainingFraction: 0.73, resetTime: '2030-01-01T00:00:00Z' },
      { id: 'gemini-weekly', window: 'weekly', remainingFraction: 0.88, resetTime: '2030-01-02T00:00:00Z' }] }] } };
  const matrix = quotaMatrix(account);
  assert.equal(matrix.gemini5h.fraction, 0.73);
  assert.equal(matrix.geminiWeek.fraction, 0.88);
  assert.equal('argonWeek' in matrix, false);
  assert.equal(lowestByKind(account).gemini.fraction, 0.73);
  assert.equal(lowestByKind(account).argon, undefined);
});

test('stable group IDs take precedence over model names', () => {
  assert.equal(quotaKind({ id: 'gemini', displayName: 'Shared quota', description: 'Argon' }), 'gemini');
  assert.equal(quotaKind({ id: '3p', displayName: 'Third party', description: 'Gemini and GPT' }), 'claude');
  assert.equal(quotaKind({ id: 'gemini-robin', displayName: 'Gemini App' }), 'gemini');
});

test('legacy group names still work and member-only descriptions do not assign quota', () => {
  assert.equal(quotaKind({ id: 'group-0', displayName: 'Gemini Models', description: 'Includes Argon' }), 'gemini');
  assert.equal(quotaKind({ id: 'group-1', displayName: 'Claude and GPT models' }), 'claude');
  assert.deepEqual(currentQuotaGroups([{ id: 'group-2', displayName: 'Gemini Argon Models' }]), []);
  assert.equal(quotaKind({ id: 'future', displayName: 'Shared quota', description: 'Gemini, Argon, Claude' }), 'other');
});

test('retired Argon rows cannot supply a balance or lower the dashboard minimum', () => {
  const bucket = fraction => ({ id: 'weekly', window: 'weekly', remainingFraction: fraction });
  const legacy = { id: 'gemini-argon-wtu', buckets: [bucket(.01)] };
  const gemini = { id: 'gemini', displayName: 'Gemini (includes Argon)', buckets: [bucket(.75)] };
  const account = { quota: { groups: [legacy, gemini] } };
  assert.deepEqual(currentQuotaGroups(account.quota.groups), [gemini]);
  assert.equal(lowestOverall(account).fraction, .75);
  assert.deepEqual(poolSummary([account]).map(row => row.kind), ['gemini', 'claude']);
  assert.equal(lowestOverall({ quota: { groups: [legacy] } }), null);
});
