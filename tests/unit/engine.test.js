'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { compressFile, decompressFile } = require('../../src/engine/huffEngine');
const { computeCodeLengths, buildDecoderTables } = require('../../src/engine/canonicalHuffman');
const { Mode, HEADER_SIZE } = require('../../src/engine/constants');

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function makeSeededRandom(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function makeSkewedBuffer(length, alphabet, seed) {
  const rng = makeSeededRandom(seed);
  const out = Buffer.allocUnsafe(length);
  for (let i = 0; i < length; i++) {
    out[i] = alphabet[Math.floor(rng() * alphabet.length)];
  }
  return out;
}

function roundTrip(tmpDir, name, payload, expectedMode) {
  const inPath = path.join(tmpDir, `${name}.in`);
  const compPath = path.join(tmpDir, `${name}.huff`);
  const decPath = path.join(tmpDir, `${name}.dec`);

  fs.writeFileSync(inPath, payload);
  const compStats = compressFile(inPath, compPath);
  assert.equal(compStats.modeCode, expectedMode, `${name}: expected mode ${expectedMode}, got ${compStats.modeCode} (${compStats.mode})`);
  assert.equal(compStats.originalSize, payload.length);
  assert.equal(compStats.outputSize, fs.statSync(compPath).size);
  assert.equal(fs.existsSync(`${compPath}.lztok`), false, 'Expected .lztok temp file to be deleted');

  const decStats = decompressFile(compPath, decPath);
  assert.equal(decStats.modeCode, expectedMode);
  assert.equal(decStats.crc32, compStats.crc32);

  const restored = fs.readFileSync(decPath);
  assert.equal(restored.length, payload.length);
  assert.equal(sha256(restored), sha256(payload));

  return { compPath, compStats, decStats };
}

test('huffEngine selects exact modes (0x00, 0x01, 0x02, 0x03) and round-trips losslessly', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'huff_eng_'));
  try {
    roundTrip(tmpDir, 'zero', Buffer.alloc(0), Mode.RawStore);
    roundTrip(tmpDir, 'one', Buffer.from([0x7f]), Mode.RawStore);
    // Single-symbol <= 19 bytes must stay RawStore (0x00), never Huffman (0x01)
    roundTrip(tmpDir, 'five_A', Buffer.alloc(5, 0x41), Mode.RawStore);
    roundTrip(tmpDir, 'nineteen_A', Buffer.alloc(19, 0x41), Mode.RawStore);
    // Single-symbol >= 20 bytes selects RLE Fast-Path (0x02) in 19 bytes
    const rle20 = roundTrip(tmpDir, 'twenty_A', Buffer.alloc(20, 0x41), Mode.RleFastPath);
    assert.equal(rle20.compStats.outputSize, HEADER_SIZE + 1);
    const rle10mb = roundTrip(tmpDir, 'ten_mb_A', Buffer.alloc(10 * 1024 * 1024, 0x41), Mode.RleFastPath);
    assert.equal(rle10mb.compStats.outputSize, HEADER_SIZE + 1);

    // Random incompressible data -> RawStore (0x00)
    roundTrip(tmpDir, 'random_256k', crypto.randomBytes(256 * 1024), Mode.RawStore);

    // Skewed i.i.d. data -> Canonical Huffman (0x01)
    const skewed = makeSkewedBuffer(256 * 1024, Buffer.from('aaabbcde'), 2026);
    roundTrip(tmpDir, 'skewed_256k', skewed, Mode.CanonicalHuffman);

    // Repetitive structured JSON -> LZ77 + Canonical Huffman (0x03)
    const line = Buffer.from('{"event":"stream_chunk","status":"ok","node":"huff_worker","bytes":65536}\n');
    const jsonBuf = Buffer.concat(Array.from({ length: 4000 }, () => line));
    const lzRes = roundTrip(tmpDir, 'structured_json', jsonBuf, Mode.Lz77CanonicalHuffman);
    assert.ok(lzRes.compStats.outputSize < jsonBuf.length / 4);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('canonicalHuffman handles 0-symbol and 1-symbol tables and Kraft overflow safely', () => {
  const emptyFreq = new Float64Array(256);
  const emptyLens = computeCodeLengths(emptyFreq, 256);
  assert.equal(emptyLens.every((x) => x === 0), true);
  assert.equal(buildDecoderTables(emptyLens, true).empty, true);
  assert.throws(() => buildDecoderTables(emptyLens, false), /empty symbol table/);

  const singleFreq = new Float64Array(256);
  singleFreq[65] = 42;
  const singleLens = computeCodeLengths(singleFreq, 256);
  assert.equal(singleLens[65], 1);
  assert.equal(singleLens.reduce((a, b) => a + b, 0), 1);

  const badKraft = new Uint8Array(256);
  badKraft[0] = 1;
  badKraft[1] = 1;
  badKraft[2] = 1; // sum = 1.5 > 1
  assert.throws(() => buildDecoderTables(badKraft, false), /invalid Kraft sum/);
});

test('huffEngine rejects corrupt containers cleanly', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'huff_corrupt_'));
  try {
    const outPath = path.join(tmpDir, 'out.bin');
    const badPath = path.join(tmpDir, 'bad.huff');

    const cases = [
      { name: 'short', buf: Buffer.from('HUFF'), re: /smaller than 18-byte/ },
      { name: 'magic', buf: Buffer.alloc(18, 0x58), re: /Invalid container magic/ },
      {
        name: 'version',
        buf: (() => {
          const b = Buffer.alloc(18);
          b.write('HUFF', 0);
          b[4] = 0x09;
          return b;
        })(),
        re: /Unsupported container version/,
      },
      {
        name: 'mode',
        buf: (() => {
          const b = Buffer.alloc(18);
          b.write('HUFF', 0);
          b[4] = 0x01;
          b[5] = 0x09;
          return b;
        })(),
        re: /Invalid compression mode/,
      },
      {
        name: 'rle_zero',
        buf: (() => {
          const b = Buffer.alloc(19);
          b.write('HUFF', 0);
          b[4] = 0x01;
          b[5] = 0x02;
          return b;
        })(),
        re: /original_size cannot be 0/,
      },
    ];

    for (const c of cases) {
      fs.writeFileSync(badPath, c.buf);
      assert.throws(() => decompressFile(badPath, outPath), c.re, c.name);
    }

    // Valid Huffman container with 1 trailing byte inside 64KB chunk
    const skewed = makeSkewedBuffer(4096, Buffer.from('aaabbcde'), 7);
    const { compPath } = roundTrip(tmpDir, 'valid_huff', skewed, Mode.CanonicalHuffman);
    fs.appendFileSync(compPath, Buffer.from([0xaa]));
    assert.throws(() => decompressFile(compPath, outPath), /trailing bytes/);

    // Flipped payload byte -> CRC32 mismatch
    const rawIn = path.join(tmpDir, 'raw.in');
    const rawComp = path.join(tmpDir, 'raw.huff');
    fs.writeFileSync(rawIn, Buffer.from('hello world'));
    compressFile(rawIn, rawComp);
    const mutated = fs.readFileSync(rawComp);
    mutated[mutated.length - 1] ^= 0x01;
    fs.writeFileSync(rawComp, mutated);
    assert.throws(() => decompressFile(rawComp, outPath), /CRC32 mismatch/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
