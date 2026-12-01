'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function stateError(file, reason, code = 'invalid_store') {
  return Object.assign(new Error(`${path.basename(file)}: ${reason}. Preserve the original and check the .bak snapshot before restarting.`), { code });
}

function readOptional(file, io) {
  try { return io.readFileSync(file, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function atomicWrite(file, text, io = fs, { prepare, exclusive = false } = {}) {
  const temporary = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    io.writeFileSync(temporary, text, { flag: 'wx', mode: 0o600 });
    prepare?.(temporary);
    if (exclusive) io.linkSync(temporary, file);
    else io.renameSync(temporary, file);
  } finally {
    try { io.rmSync(temporary, { force: true }); } catch { /* preserve the write failure */ }
  }
}

class JsonSnapshot {
  constructor(file, io = fs) {
    this.file = file;
    this.io = io;
    this.previous = undefined;
  }

  read(validate, initial) {
    const raw = readOptional(this.file, this.io);
    if (raw === null) {
      if (readOptional(this.file + '.bak', this.io) !== null) throw stateError(this.file, 'primary file is missing but a backup exists');
      this.previous = null;
      return initial;
    }
    let parsed;
    try { parsed = JSON.parse(raw); }
    catch { throw stateError(this.file, 'invalid JSON'); }
    let valid = false;
    try { valid = validate(parsed); } catch { /* schema errors may contain private input */ }
    if (!valid) throw stateError(this.file, 'unsupported schema');
    this.previous = raw;
    return parsed;
  }

  assertCurrent() {
    if (this.previous === undefined || readOptional(this.file, this.io) !== this.previous
        || (this.previous === null && readOptional(this.file + '.bak', this.io) !== null)) {
      throw stateError(this.file, 'file changed since it was loaded', 'store_changed');
    }
  }

  write(value) {
    this.assertCurrent();
    this.io.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const next = JSON.stringify(value) + '\n';
    atomicWrite(this.file + '.bak', this.previous ?? next, this.io);
    try { atomicWrite(this.file, next, this.io); }
    catch (error) {
      // An unsuccessful first commit must not leave an unissued key or setting
      // available to an ordinary manual restore. On cleanup failure startup stops.
      if (this.previous === null) {
        try { this.io.unlinkSync(this.file + '.bak'); } catch { /* retain the first error */ }
      }
      throw error;
    }
    this.previous = next;
  }
}

module.exports = { atomicWrite, JsonSnapshot, object, stateError };
