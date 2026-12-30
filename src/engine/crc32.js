'use strict';

const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i >>> 0;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? ((0xedb88320 ^ (c >>> 1)) >>> 0) : (c >>> 1);
  }
  CRC32_TABLE[i] = c >>> 0;
}

function computeCrc32Update(crc, buffer, length = buffer.length) {
  let c = (~(crc >>> 0)) >>> 0;
  for (let i = 0; i < length; i++) {
    c = (CRC32_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8)) >>> 0;
  }
  return (~c) >>> 0;
}

function computeCrc32(buffer) {
  return computeCrc32Update(0, buffer, buffer.length);
}

function formatCrc32Hex(crc) {
  return `0x${(crc >>> 0).toString(16).toUpperCase().padStart(8, '0')}`;
}

module.exports = { computeCrc32Update, computeCrc32, formatCrc32Hex };
