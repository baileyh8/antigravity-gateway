'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const assert = require('node:assert/strict');

function verifyNativePackage(root) {
  const native = path.join(root, 'native');
  assert.match(fs.readFileSync(path.join(native, 'GO-LICENSE'), 'utf8'), /Go Authors/);
  const bin = path.join(native, 'bin');
  const manifest = JSON.parse(fs.readFileSync(path.join(bin, 'manifest.json'), 'utf8'));
  const targets = ['darwin', 'linux', 'win32'].flatMap(os => ['arm64', 'x64'].map(arch => os + '-' + arch));
  assert.deepEqual(Object.keys(manifest.platforms).sort(), targets, 'Incomplete native platform manifest');
  for (const target of targets) {
    const entry = manifest.platforms[target];
    assert.equal(entry.file, 'agy-transport-' + target + '.gz');
    const packed = fs.readFileSync(path.join(bin, entry.file));
    const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
    assert.equal(hash(packed), entry.compressedSha256, target);
    const binary = zlib.gunzipSync(packed);
    assert.equal(binary.length, entry.bytes, target);
    assert.equal(hash(binary), entry.sha256, target);
  }
}

if (require.main === module) verifyNativePackage(path.resolve(process.argv[2] || '.'));
module.exports = { verifyNativePackage };
