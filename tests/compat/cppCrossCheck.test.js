'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { compressFile, decompressFile } = require('../../src/engine/huffEngine');

const LEGACY_CPP_DIR = path.resolve(__dirname, '../../legacy-cpp');

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function makeSkewedBuffer(length, alphabet, seed) {
  let s = seed >>> 0;
  const out = Buffer.allocUnsafe(length);
  for (let i = 0; i < length; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    out[i] = alphabet[Math.floor((s / 0x100000000) * alphabet.length)];
  }
  return out;
}

function hasGpp() {
  try {
    execFileSync('g++', ['--version'], { stdio: 'ignore' });
    return true;
  } catch (_) {
    return false;
  }
}

test('Node.js and legacy C++17 engines are byte-compatible across modes 0x00–0x03', (t) => {
  if (!hasGpp()) {
    t.skip('g++ not installed; skipping C++ cross-compatibility test');
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'huff_compat_'));
  const driverCpp = path.join(tmpDir, 'driver.cpp');
  const driverExe = path.join(tmpDir, process.platform === 'win32' ? 'huff_driver.exe' : 'huff_driver');

  fs.writeFileSync(
    driverCpp,
    `
#include "huff_engine.hpp"
#include <iostream>
#include <string>

int main(int argc, char** argv) {
    if (argc != 4) return 2;
    std::string op = argv[1];
    try {
        if (op == "compress") {
            huffstream::HardenedEngine::compress_file(argv[2], argv[3]);
        } else if (op == "decompress") {
            huffstream::HardenedEngine::decompress_file(argv[2], argv[3]);
        } else {
            return 2;
        }
        return 0;
    } catch (const std::exception& ex) {
        std::cerr << ex.what() << std::endl;
        return 1;
    }
}
`
  );

  try {
    execFileSync('g++', [
      '-std=c++17',
      '-O2',
      `-I${path.join(LEGACY_CPP_DIR, 'include')}`,
      path.join(LEGACY_CPP_DIR, 'src/huff_engine.cpp'),
      driverCpp,
      '-o',
      driverExe,
    ]);

    const samples = [
      ['zero', Buffer.alloc(0)],
      ['one', Buffer.from([0x7f])],
      ['five_A', Buffer.alloc(5, 0x41)],
      ['rle_200k', Buffer.alloc(200 * 1024, 0x41)],
      ['random_64k', crypto.randomBytes(64 * 1024)],
      ['skewed_128k', makeSkewedBuffer(128 * 1024, Buffer.from('aaabbcde'), 2026)],
      [
        'json_128k',
        Buffer.concat(
          Array.from({ length: 1800 }, () =>
            Buffer.from('{"event":"stream_chunk","status":"ok","node":"huff","bytes":65536}\n')
          )
        ),
      ],
    ];

    for (const [name, payload] of samples) {
      const origPath = path.join(tmpDir, `${name}.orig`);
      const nodeHuff = path.join(tmpDir, `${name}.node.huff`);
      const cppHuff = path.join(tmpDir, `${name}.cpp.huff`);
      const nodeToCpp = path.join(tmpDir, `${name}.n2c.dec`);
      const cppToNode = path.join(tmpDir, `${name}.c2n.dec`);

      fs.writeFileSync(origPath, payload);

      // Node compress -> C++ decompress
      const nodeStats = compressFile(origPath, nodeHuff);
      execFileSync(driverExe, ['decompress', nodeHuff, nodeToCpp]);
      assert.equal(sha256(fs.readFileSync(nodeToCpp)), sha256(payload), `${name}: Node->C++ mismatch`);

      // C++ compress -> Node decompress
      execFileSync(driverExe, ['compress', origPath, cppHuff]);
      const decStats = decompressFile(cppHuff, cppToNode);
      assert.equal(sha256(fs.readFileSync(cppToNode)), sha256(payload), `${name}: C++->Node mismatch`);
      assert.equal(decStats.modeCode, nodeStats.modeCode, `${name}: mode mismatch`);

      // Exact binary parity of compressed .huff container!
      assert.equal(
        fs.readFileSync(nodeHuff).equals(fs.readFileSync(cppHuff)),
        true,
        `${name}: .huff binary mismatch between Node and C++`
      );
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
