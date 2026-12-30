'use strict';

const fs = require('node:fs');
const {
  CHUNK_SIZE,
  LZ_SYM_ALPHABET,
  LZ_DIST_ALPHABET,
  LZ_WINDOW_SIZE,
  LZ_MAX_DISTANCE,
  LZ_MAX_MATCH_LEN,
  LZ_HASH_SIZE,
  LZ_MAX_CHAIN,
  encodeLength,
  encodeDistance,
} = require('./constants');
const { writeExactSync } = require('./bitStream');

const WINDOW_MASK = LZ_WINDOW_SIZE - 1;
const HASH_MASK = LZ_HASH_SIZE - 1;

function hash3(a, b, c) {
  const v = ((a << 16) | (b << 8) | c) >>> 0;
  return (((Math.imul(v, 2654435761) >>> 0) >>> 18) & HASH_MASK) >>> 0;
}

class Lz77StreamTokenizer {
  constructor() {
    this.buf = Buffer.allocUnsafe(LZ_WINDOW_SIZE + CHUNK_SIZE + LZ_MAX_MATCH_LEN);
    // Float64Array stores exact integers up to 2^53 (avoids 32-bit signed overflow on >2GB files)
    this.head = new Float64Array(LZ_HASH_SIZE).fill(-1);
    this.prev = new Float64Array(LZ_WINDOW_SIZE).fill(-1);
  }

  tokenizeStream(inFd, tokFd) {
    const symFreq = new Float64Array(LZ_SYM_ALPHABET);
    const distFreq = new Float64Array(LZ_DIST_ALPHABET);
    let extraBitsTotal = 0;
    let tokenCount = 0;

    const tokBuf = Buffer.allocUnsafe(CHUNK_SIZE);
    let tokPos = 0;

    const flushTok = () => {
      if (tokPos > 0) {
        writeExactSync(tokFd, tokBuf, tokPos);
        tokPos = 0;
      }
    };

    const emitLiteral = (lit) => {
      if (tokPos + 2 > tokBuf.length) flushTok();
      tokBuf[tokPos++] = 0x00;
      tokBuf[tokPos++] = lit;
      symFreq[lit]++;
      tokenCount++;
    };

    const emitMatch = (len, dist) => {
      if (tokPos + 4 > tokBuf.length) flushTok();
      tokBuf[tokPos++] = 0x01;
      tokBuf[tokPos++] = (len - 3) & 0xff;
      tokBuf[tokPos++] = dist & 0xff;
      tokBuf[tokPos++] = (dist >>> 8) & 0xff;

      const l = encodeLength(len);
      const d = encodeDistance(dist);
      symFreq[l.sym]++;
      distFreq[d.sym]++;
      extraBitsTotal += l.extraBits + d.extraBits;
      tokenCount++;
    };

    const buf = this.buf;
    const head = this.head;
    const prev = this.prev;

    let bufBaseAbs = 0;
    let pos = 0;
    let validEnd = 0;
    let eof = false;

    while (!eof || pos < validEnd) {
      if (!eof && validEnd < LZ_WINDOW_SIZE + CHUNK_SIZE) {
        const space = buf.length - validEnd;
        const toRead = Math.min(space, CHUNK_SIZE);
        const n = fs.readSync(inFd, buf, validEnd, toRead, null);
        if (n === 0) {
          eof = true;
        } else {
          validEnd += n;
        }
      }

      const processLimit = eof
        ? validEnd
        : validEnd > LZ_MAX_MATCH_LEN
          ? validEnd - LZ_MAX_MATCH_LEN
          : 0;

      while (pos < processLimit) {
        const absI = bufBaseAbs + pos;
        let bestLen = 0;
        let bestDist = 0;

        if (pos + 3 <= validEnd) {
          const h = hash3(buf[pos], buf[pos + 1], buf[pos + 2]);
          let candAbs = head[h];
          let steps = 0;

          while (candAbs >= 0 && steps < LZ_MAX_CHAIN) {
            const dist = absI - candAbs;
            if (dist <= 0 || dist > LZ_MAX_DISTANCE) break;

            const candPos = candAbs - bufBaseAbs;
            const maxLen = Math.min(LZ_MAX_MATCH_LEN, validEnd - pos);

            if (bestLen < maxLen && buf[candPos + bestLen] === buf[pos + bestLen]) {
              let len = 0;
              while (len < maxLen && buf[candPos + len] === buf[pos + len]) {
                len++;
              }
              if (len >= 3 && len > bestLen) {
                bestLen = len;
                bestDist = dist;
                if (bestLen === maxLen) break;
              }
            }

            candAbs = prev[candAbs & WINDOW_MASK];
            steps++;
          }

          prev[absI & WINDOW_MASK] = head[h];
          head[h] = absI;
        }

        if (bestLen >= 3) {
          emitMatch(bestLen, bestDist);
          for (let k = 1; k < bestLen; k++) {
            const p = pos + k;
            if (p + 3 <= validEnd) {
              const absP = bufBaseAbs + p;
              const h2 = hash3(buf[p], buf[p + 1], buf[p + 2]);
              prev[absP & WINDOW_MASK] = head[h2];
              head[h2] = absP;
            }
          }
          pos += bestLen;
        } else {
          emitLiteral(buf[pos]);
          pos++;
        }
      }

      if (pos > LZ_WINDOW_SIZE) {
        const shift = pos - LZ_WINDOW_SIZE;
        buf.copyWithin(0, shift, validEnd);
        bufBaseAbs += shift;
        pos -= shift;
        validEnd -= shift;
      }
    }

    flushTok();
    return { symFreq, distFreq, extraBitsTotal, tokenCount };
  }
}

module.exports = { Lz77StreamTokenizer, hash3 };
