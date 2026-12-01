'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

test('editing, removing and reading notes retain corrupt originals and recover the previous revision', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-notes-recovery-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  process.env.AGY_MANAGER_DATA_DIR = dir;
  process.env.AGY_SESSION_SECRET = 'synthetic-notes-fixture';
  const notes = require('../src/notes');
  const file = path.join(dir, 'notes.json');
  assert.deepEqual(notes.all(), {});
  notes.set('a', 'first', 'tester');
  notes.set('b', 'second', 'tester');
  const backup = fs.readFileSync(file + '.bak', 'utf8');
  for (const raw of ['null', '{}', '{truncated', '{"version":1,"notes":{"a":{}}}']) {
    fs.writeFileSync(file, raw);
    assert.throws(() => notes.all(), { code: 'invalid_notes_store' });
    assert.throws(() => notes.set('a', 'replace', 'actor'), { code: 'invalid_notes_store' });
    assert.throws(() => notes.remove('a'), { code: 'invalid_notes_store' });
    assert.equal(fs.readFileSync(file, 'utf8'), raw);
    assert.equal(fs.readFileSync(file + '.bak', 'utf8'), backup);
  }
  fs.rmSync(file);
  assert.throws(() => notes.all(), { code: 'invalid_notes_store' });
  const result = spawnSync(process.execPath, [path.resolve(__dirname, '../../../src/recover-store.js'), file, '--restore'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(notes.all().a.text, 'first');
  assert.equal(notes.all().b, undefined);
  notes.remove('a');
  assert.deepEqual(notes.all(), {});
});
