'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { computeCrc32, computeCrc32Update, formatCrc32Hex } = require('../../src/engine/crc32');

test('CRC32 matches standard IEEE 802.3 vectors (including >= 2^31 unsigned values)', () => {
  assert.equal(computeCrc32(Buffer.alloc(0)), 0x00000000);
  assert.equal(formatCrc32Hex(0), '0x00000000');

  const vec = computeCrc32(Buffer.from('123456789', 'ascii'));
  assert.equal(vec, 0xcbf43926);
  assert.ok(vec > 0x7fffffff, 'Expected unsigned value >= 2^31');
  assert.equal(formatCrc32Hex(vec), '0xCBF43926');
});

test('CRC32 streaming update matches single-shot computation across chunk boundaries', () => {
  const payload = Buffer.from('HuffStream streaming CRC32 boundary check 0123456789!'.repeat(250));
  const full = computeCrc32(payload);

  let rolling = 0;
  const chunkSizes = [1, 7, 13, 64, 1024, 33];
  let offset = 0;
  let idx = 0;
  while (offset < payload.length) {
    const size = Math.min(chunkSizes[idx % chunkSizes.length], payload.length - offset);
    rolling = computeCrc32Update(rolling, payload.subarray(offset, offset + size), size);
    offset += size;
    idx++;
  }

  assert.equal(rolling >>> 0, full >>> 0);
});
