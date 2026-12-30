'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { BitWriter, BitReader } = require('../../src/engine/bitStream');

test('BitWriter and BitReader (hi, lo) uint32 round-trip lengths 1..32 across register boundaries', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'huff_bit_'));
  const filePath = path.join(tmpDir, 'bits.bin');

  const entries = [];
  for (let len = 1; len <= 32; len++) {
    const mask = len === 32 ? 0xffffffff : ((1 << len) - 1) >>> 0;
    const val = (0xa5f03c9d & mask) >>> 0;
    entries.push({ val, len });
  }
  // Extra odd-width pattern to force bitCount = 1..7 when writing 32-bit values
  entries.push({ val: 1, len: 1 });
  entries.push({ val: 0xdeadbeef, len: 32 });
  entries.push({ val: 0b101, len: 3 });
  entries.push({ val: 0xcafebabe, len: 32 });
  entries.push({ val: 0b11, len: 2 });

  let wfd = null;
  let rfd = null;
  try {
    wfd = fs.openSync(filePath, 'w');
    const writer = new BitWriter(wfd);
    for (const e of entries) {
      writer.writeBits(e.val, e.len);
    }
    writer.flush();
    fs.closeSync(wfd);
    wfd = null;

    rfd = fs.openSync(filePath, 'r');
    const reader = new BitReader(rfd);
    for (const e of entries) {
      const got = reader.readBits(e.len);
      assert.equal(got >>> 0, e.val >>> 0, `Mismatch for len=${e.len}`);
    }
    assert.equal(reader.hasTrailingBytes(), false);
    fs.closeSync(rfd);
    rfd = null;

    // Append 1 trailing byte and verify hasTrailingBytes catches it even inside the 64KB chunk
    fs.appendFileSync(filePath, Buffer.from([0x00]));
    rfd = fs.openSync(filePath, 'r');
    const reader2 = new BitReader(rfd);
    for (const e of entries) {
      assert.equal(reader2.readBits(e.len) >>> 0, e.val >>> 0);
    }
    assert.equal(reader2.hasTrailingBytes(), true);
  } finally {
    if (wfd !== null) fs.closeSync(wfd);
    if (rfd !== null) fs.closeSync(rfd);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
