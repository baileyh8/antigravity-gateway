#!/usr/bin/env node
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { atomicWrite, object } = require('./json-snapshot');
const { validKeyStore } = require('./key-store');
const { validModelSettings } = require('./model-settings');
const { UsageHistory, validUsage } = require('./usage-history');

function digest(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex'); }

function validate(name, bytes, directory, io) {
  let value;
  try { value = JSON.parse(bytes); } catch { throw new Error('Invalid JSON'); }
  let valid = false;
  try {
    switch (name) {
      case 'api-keys.json': valid = validKeyStore(value); break;
      case 'models.json': valid = validModelSettings(value); break;
      case 'notes.json':
        valid = value?.version === 1 && object(value.notes) && Object.entries(value.notes).every(([id, note]) =>
          id.length > 0 && id.length <= 200 && !['__proto__', 'constructor', 'prototype'].includes(id) && typeof note?.text === 'string');
        break;
      case 'usage-state.json': valid = validUsage(value); break;
    }
  } catch { /* Never echo values from a sensitive store. */ }
  if (!valid) throw new Error('Unsupported file or invalid schema');
  if (name === 'usage-state.json') new UsageHistory(directory, io).load(value);
  return value;
}

function regularFile(io, file) {
  const stat = io.lstatSync(file);
  if (!stat.isFile()) throw new Error('Expected a regular file: ' + path.basename(file));
  return stat;
}

function writeOwned(io, file, bytes, owner, { exclusive = false } = {}) {
  atomicWrite(file, bytes, io, { exclusive, prepare(temporary) {
    if (process.platform === 'win32') return;
    let current = regularFile(io, temporary);
    if (current.uid !== owner.uid || current.gid !== owner.gid) {
      io.chownSync(temporary, owner.uid, owner.gid);
      current = regularFile(io, temporary);
    }
    if (current.uid !== owner.uid || current.gid !== owner.gid) throw new Error('Could not preserve file owner and group');
  } });
}

function run([source, action = '--check', output, ...extra], io = fs) {
  if (!source || !['--check', '--restore', '--export-usage-v2'].includes(action) || Boolean(output) !== (action === '--export-usage-v2') || extra.length) {
    throw new Error('Usage: node src/recover-store.js PRIMARY [--check | --restore | --export-usage-v2 NEW_FILE]');
  }
  const file = path.resolve(source);
  const directory = path.dirname(file);
  const name = path.basename(file);
  if (action === '--export-usage-v2') {
    if (name !== 'usage-state.json') throw new Error('Expected usage-state.json');
    const owner = regularFile(io, file);
    const value = validate(name, io.readFileSync(file), directory, io);
    delete value.days;
    value.version = 2;
    writeOwned(io, output, JSON.stringify(value) + '\n', owner, { exclusive: true });
    console.log('Exported v2 ledger to ' + output);
    return;
  }
  const backupOwner = regularFile(io, file + '.bak');
  const bytes = io.readFileSync(file + '.bak');
  validate(name, bytes, directory, io);
  const sha256 = digest(bytes);
  if (action === '--check') { console.log('Valid backup ' + name + ' SHA256 ' + sha256); return; }

  const id = new Date().toISOString().replace(/:/g, '-') + '.' + crypto.randomUUID();
  let original = null;
  let owner = backupOwner;
  try {
    owner = regularFile(io, file);
    original = io.readFileSync(file);
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const archive = original === null ? null : name + '.before-recovery.' + id;
  if (archive) writeOwned(io, path.join(directory, archive), original, owner, { exclusive: true });
  const audit = path.join(directory, 'store-recovery.jsonl');
  const entry = { id, file: name, originalSha256: original === null ? null : digest(original), archive, restoredSha256: sha256 };
  function record(status) {
    const line = JSON.stringify({ ...entry, at: new Date().toISOString(), status }) + '\n';
    try { regularFile(io, audit); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      writeOwned(io, audit, line, owner, { exclusive: true });
      return;
    }
    io.appendFileSync(audit, line, { flag: io.constants.O_APPEND | io.constants.O_WRONLY | (io.constants.O_NOFOLLOW ?? 0) });
  }
  record('started');
  try { writeOwned(io, file, bytes, owner); }
  catch (error) {
    try { record('failed'); } catch { /* retain the restore error */ }
    throw error;
  }
  record('restored');
  console.log('Restored ' + name + ' SHA256 ' + sha256 + '. Audit: ' + audit);
}

if (require.main === module) {
  try { run(process.argv.slice(2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}

module.exports = { run };
