'use strict';

const MAGIC = Buffer.from('HUFF', 'ascii');
const FORMAT_VERSION = 0x01;
const HEADER_SIZE = 18; // magic(4) + ver(1) + mode(1) + orig_size(8) + crc32(4)
const CHUNK_SIZE = 65536; // 64KB streaming I/O chunks
const MAX_CODE_BITS = 32;

const LZ_SYM_ALPHABET = 284; // 0..255 literals + 256..283 match lengths (3..258)
const LZ_DIST_ALPHABET = 32; // 0..31 distances (1..65536)
const LZ_MIN_ENABLE_SIZE = 32;
const LZ_WINDOW_SIZE = 65536;
const LZ_MAX_DISTANCE = 65535;
const LZ_MAX_MATCH_LEN = 258;
const LZ_HASH_SIZE = 16384;
const LZ_MAX_CHAIN = 32;

const Mode = Object.freeze({
  RawStore: 0x00,
  CanonicalHuffman: 0x01,
  RleFastPath: 0x02,
  Lz77CanonicalHuffman: 0x03,
});

function modeToString(mode) {
  switch (mode) {
    case Mode.RawStore:
      return '0x00 (Raw Store)';
    case Mode.CanonicalHuffman:
      return '0x01 (Canonical Huffman)';
    case Mode.RleFastPath:
      return '0x02 (RLE Fast-Path)';
    case Mode.Lz77CanonicalHuffman:
      return '0x03 (LZ77 + Canonical Huffman)';
    default:
      return 'Unknown';
  }
}

// DEFLATE-style length bases/extra bits for codes 256..283 (lengths 3..258)
const LEN_BASE = Uint16Array.from([
  3, 4, 5, 6, 7, 8, 9, 10,
  11, 13, 15, 17,
  19, 23, 27, 31,
  35, 43, 51, 59,
  67, 83, 99, 115,
  131, 163, 195, 227,
]);

const LEN_EXTRA_BITS = Uint8Array.from([
  0, 0, 0, 0, 0, 0, 0, 0,
  1, 1, 1, 1,
  2, 2, 2, 2,
  3, 3, 3, 3,
  4, 4, 4, 4,
  5, 5, 5, 5,
]);

// Distance bases/extra bits for codes 0..31 (distances 1..65536)
const DIST_BASE = Uint32Array.from([
  1, 2, 3, 4,
  5, 7, 9, 13,
  17, 25, 33, 49,
  65, 97, 129, 193,
  257, 385, 513, 769,
  1025, 1537, 2049, 3073,
  4097, 6145, 8193, 12289,
  16385, 24577, 32769, 49153,
]);

const DIST_EXTRA_BITS = Uint8Array.from([
  0, 0, 0, 0,
  1, 1, 2, 2,
  3, 3, 4, 4,
  5, 5, 6, 6,
  7, 7, 8, 8,
  9, 9, 10, 10,
  11, 11, 12, 12,
  13, 13, 14, 14,
]);

function encodeLength(length) {
  for (let i = LEN_BASE.length - 1; i >= 0; i--) {
    if (length >= LEN_BASE[i]) {
      return {
        sym: 256 + i,
        extraVal: length - LEN_BASE[i],
        extraBits: LEN_EXTRA_BITS[i],
      };
    }
  }
  return { sym: 256, extraVal: 0, extraBits: 0 };
}

function encodeDistance(dist) {
  for (let i = DIST_BASE.length - 1; i >= 0; i--) {
    if (dist >= DIST_BASE[i]) {
      return {
        sym: i,
        extraVal: dist - DIST_BASE[i],
        extraBits: DIST_EXTRA_BITS[i],
      };
    }
  }
  return { sym: 0, extraVal: 0, extraBits: 0 };
}

module.exports = {
  MAGIC,
  FORMAT_VERSION,
  HEADER_SIZE,
  CHUNK_SIZE,
  MAX_CODE_BITS,
  LZ_SYM_ALPHABET,
  LZ_DIST_ALPHABET,
  LZ_MIN_ENABLE_SIZE,
  LZ_WINDOW_SIZE,
  LZ_MAX_DISTANCE,
  LZ_MAX_MATCH_LEN,
  LZ_HASH_SIZE,
  LZ_MAX_CHAIN,
  Mode,
  modeToString,
  LEN_BASE,
  LEN_EXTRA_BITS,
  DIST_BASE,
  DIST_EXTRA_BITS,
  encodeLength,
  encodeDistance,
};
