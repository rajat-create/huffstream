'use strict';

const fs = require('node:fs');
const { CHUNK_SIZE } = require('./constants');

function writeExactSync(fd, buffer, length) {
  let offset = 0;
  while (offset < length) {
    const written = fs.writeSync(fd, buffer, offset, length - offset, null);
    if (written <= 0) {
      throw new Error('Failed writing to output file');
    }
    offset += written;
  }
}

// 64-bit MSB-first register implemented with two unsigned 32-bit integers (hi, lo)
// to avoid BigInt heap allocations on the compression/decompression hot path.
class BitWriter {
  constructor(fd, chunkSize = CHUNK_SIZE) {
    this.fd = fd;
    this.outBuf = Buffer.allocUnsafe(chunkSize);
    this.outPos = 0;
    this.hi = 0;
    this.lo = 0;
    this.bitCount = 0;
    this.bytesWritten = 0;
  }

  writeBits(code, len) {
    if (len === 0) return;

    // Entry invariant: 0 <= bitCount <= 7 and 1 <= len <= 32, so bitCount + len <= 39 <= 64.
    const masked = len === 32 ? (code >>> 0) : ((code & ((1 << len) - 1)) >>> 0);
    const total = this.bitCount + len;

    if (total <= 32) {
      const shift = 32 - total; // 0..31
      this.hi = (this.hi | ((masked << shift) >>> 0)) >>> 0;
    } else {
      const lowBits = total - 32; // 1..7
      this.hi = (this.hi | (masked >>> lowBits)) >>> 0;
      this.lo = (this.lo | ((masked << (32 - lowBits)) >>> 0)) >>> 0;
    }
    this.bitCount = total;

    while (this.bitCount >= 8) {
      this._emitByte((this.hi >>> 24) & 0xff);
      this.hi = (((this.hi << 8) >>> 0) | (this.lo >>> 24)) >>> 0;
      this.lo = (this.lo << 8) >>> 0;
      this.bitCount -= 8;
    }
  }

  flush() {
    while (this.bitCount >= 8) {
      this._emitByte((this.hi >>> 24) & 0xff);
      this.hi = (((this.hi << 8) >>> 0) | (this.lo >>> 24)) >>> 0;
      this.lo = (this.lo << 8) >>> 0;
      this.bitCount -= 8;
    }
    if (this.bitCount > 0) {
      this._emitByte((this.hi >>> 24) & 0xff);
      this.hi = 0;
      this.lo = 0;
      this.bitCount = 0;
    }
    this._flushBytes();
  }

  _emitByte(byte) {
    this.outBuf[this.outPos++] = byte;
    this.bytesWritten++;
    if (this.outPos === this.outBuf.length) {
      this._flushBytes();
    }
  }

  _flushBytes() {
    if (this.outPos > 0) {
      writeExactSync(this.fd, this.outBuf, this.outPos);
      this.outPos = 0;
    }
  }
}

class BitReader {
  constructor(fd, chunkSize = CHUNK_SIZE) {
    this.fd = fd;
    this.inBuf = Buffer.allocUnsafe(chunkSize);
    this.inPos = 0;
    this.inLen = 0;
    this.hi = 0;
    this.lo = 0;
    this.bitCount = 0;
  }

  readBit() {
    if (this.bitCount === 0) {
      this._refill();
      if (this.bitCount === 0) return -1;
    }
    const bit = this.hi >>> 31;
    this.hi = (((this.hi << 1) >>> 0) | (this.lo >>> 31)) >>> 0;
    this.lo = (this.lo << 1) >>> 0;
    this.bitCount--;
    return bit;
  }

  readBits(nbits) {
    if (nbits === 0) return 0;
    if (this.bitCount < nbits) {
      this._refill();
      if (this.bitCount < nbits) return -1;
    }
    const val = (this.hi >>> (32 - nbits)) >>> 0;
    if (nbits === 32) {
      this.hi = this.lo;
      this.lo = 0;
    } else {
      this.hi = (((this.hi << nbits) >>> 0) | (this.lo >>> (32 - nbits))) >>> 0;
      this.lo = (this.lo << nbits) >>> 0;
    }
    this.bitCount -= nbits;
    return val >>> 0;
  }

  refillForSymbol() {
    if (this.bitCount <= 32) {
      this._refill();
    }
  }

  hasTrailingBytes() {
    if (this.bitCount >= 8 || this.inPos < this.inLen) {
      return true;
    }
    const extraBuf = Buffer.allocUnsafe(1);
    return fs.readSync(this.fd, extraBuf, 0, 1, null) !== 0;
  }

  _refill() {
    while (this.bitCount <= 56) {
      if (this.inPos === this.inLen) {
        this.inLen = fs.readSync(this.fd, this.inBuf, 0, this.inBuf.length, null);
        this.inPos = 0;
        if (this.inLen === 0) break;
      }
      const b = this.inBuf[this.inPos++] & 0xff;
      const shift = 56 - this.bitCount; // 0..56
      if (shift >= 32) {
        this.hi = (this.hi | ((b << (shift - 32)) >>> 0)) >>> 0;
      } else if (shift > 24) {
        const inLo = 32 - shift; // 1..7
        this.hi = (this.hi | (b >>> inLo)) >>> 0;
        this.lo = (this.lo | ((b << (32 - inLo)) >>> 0)) >>> 0;
      } else {
        this.lo = (this.lo | ((b << shift) >>> 0)) >>> 0;
      }
      this.bitCount += 8;
    }
  }
}

module.exports = { BitWriter, BitReader, writeExactSync };
