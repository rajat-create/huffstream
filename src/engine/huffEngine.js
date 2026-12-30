'use strict';

const fs = require('node:fs');
const { performance } = require('node:perf_hooks');
const {
  MAGIC,
  FORMAT_VERSION,
  HEADER_SIZE,
  CHUNK_SIZE,
  LZ_SYM_ALPHABET,
  LZ_DIST_ALPHABET,
  LZ_MIN_ENABLE_SIZE,
  LZ_WINDOW_SIZE,
  LZ_MAX_DISTANCE,
  Mode,
  modeToString,
  LEN_BASE,
  LEN_EXTRA_BITS,
  DIST_BASE,
  DIST_EXTRA_BITS,
  encodeLength,
  encodeDistance,
} = require('./constants');
const { computeCrc32Update, formatCrc32Hex } = require('./crc32');
const { BitWriter, BitReader, writeExactSync } = require('./bitStream');
const {
  computeCodeLengths,
  buildCanonicalCodes,
  buildDecoderTables,
  decodeCanonicalSymbol,
} = require('./canonicalHuffman');
const { Lz77StreamTokenizer } = require('./lz77');

const WINDOW_MASK = LZ_WINDOW_SIZE - 1;

function readExactSync(fd, buffer, length, position = null) {
  let offset = 0;
  let pos = position;
  while (offset < length) {
    const n = fs.readSync(fd, buffer, offset, length - offset, pos);
    if (n <= 0) {
      throw new Error('Unexpected EOF while reading file');
    }
    offset += n;
    if (pos !== null) pos += n;
  }
}

function unlinkQuietSync(filePath) {
  try {
    fs.unlinkSync(filePath);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      // Best-effort cleanup inside finally
    }
  }
}

function closeQuietSync(fd) {
  if (fd !== null && fd !== undefined) {
    try {
      fs.closeSync(fd);
    } catch (_) {
      // Ignore already-closed descriptor
    }
  }
}

function computeRatioPercent(originalSize, compressedSize) {
  if (originalSize === 0) return 0;
  return Number((((originalSize - compressedSize) / originalSize) * 100).toFixed(2));
}

function compressFile(inputPath, outputPath) {
  const startMs = performance.now();
  const tokPath = `${outputPath}.lztok`;

  let inFd = null;
  let outFd = null;

  try {
    inFd = fs.openSync(inputPath, 'r');
    outFd = fs.openSync(outputPath, 'w');

    const freq = new Float64Array(256);
    const chunk = Buffer.allocUnsafe(CHUNK_SIZE);
    let originalSize = 0;
    let crc32 = 0;
    let readPos = 0;

    // Pass 1: 64KB chunk streaming -> frequency table + IEEE CRC32
    while (true) {
      const n = fs.readSync(inFd, chunk, 0, chunk.length, readPos);
      if (n === 0) break;
      readPos += n;
      originalSize += n;
      crc32 = computeCrc32Update(crc32, chunk, n);
      for (let i = 0; i < n; i++) {
        freq[chunk[i]]++;
      }
    }

    let uniqueSymbols = 0;
    let singleSymbol = 0;
    for (let s = 0; s < 256; s++) {
      if (freq[s] > 0) {
        uniqueSymbols++;
        singleSymbol = s;
      }
    }

    let codeLengths = null;
    let canonicalCodes = null;
    let lzSymLengths = null;
    let lzSymCodes = null;
    let lzDistLengths = null;
    let lzDistCodes = null;
    let lzTokenCount = 0;

    let chosenMode = Mode.RawStore;
    let outputSize = HEADER_SIZE + originalSize;

    // Mode selection (exact parity with legacy-cpp/src/huff_engine.cpp)
    if (originalSize === 0) {
      chosenMode = Mode.RawStore;
      outputSize = HEADER_SIZE;
    } else if (uniqueSymbols === 1) {
      const rleTotal = HEADER_SIZE + 1;
      if (rleTotal >= originalSize) {
        chosenMode = Mode.RawStore;
        outputSize = HEADER_SIZE + originalSize;
      } else {
        chosenMode = Mode.RleFastPath;
        outputSize = rleTotal;
      }
    } else {
      // Candidate 0x01: Order-0 Canonical Huffman
      codeLengths = computeCodeLengths(freq, 256);
      let huffBits = 0;
      for (let s = 0; s < 256; s++) {
        if (freq[s] > 0) huffBits += freq[s] * codeLengths[s];
      }
      const huffTotal = HEADER_SIZE + 256 + Math.ceil(huffBits / 8);

      // Candidate 0x03: Bounded-window LZ77 + Canonical Huffman
      let hasLzCandidate = false;
      let lzTotal = Number.POSITIVE_INFINITY;

      if (originalSize >= LZ_MIN_ENABLE_SIZE) {
        let tokFd = null;
        let lzSummary = null;
        try {
          tokFd = fs.openSync(tokPath, 'w');
          fs.closeSync(inFd);
          inFd = null;
          inFd = fs.openSync(inputPath, 'r');

          const tokenizer = new Lz77StreamTokenizer();
          lzSummary = tokenizer.tokenizeStream(inFd, tokFd);
        } finally {
          closeQuietSync(tokFd);
        }

        lzTokenCount = lzSummary.tokenCount;
        lzSymLengths = computeCodeLengths(lzSummary.symFreq, LZ_SYM_ALPHABET);
        lzDistLengths = computeCodeLengths(lzSummary.distFreq, LZ_DIST_ALPHABET);

        let lzBits = lzSummary.extraBitsTotal;
        for (let s = 0; s < LZ_SYM_ALPHABET; s++) {
          if (lzSummary.symFreq[s] > 0) lzBits += lzSummary.symFreq[s] * lzSymLengths[s];
        }
        for (let d = 0; d < LZ_DIST_ALPHABET; d++) {
          if (lzSummary.distFreq[d] > 0) lzBits += lzSummary.distFreq[d] * lzDistLengths[d];
        }

        lzTotal = HEADER_SIZE + LZ_SYM_ALPHABET + LZ_DIST_ALPHABET + Math.ceil(lzBits / 8);
        hasLzCandidate = true;
      }

      if (hasLzCandidate && lzTotal < huffTotal && lzTotal < originalSize) {
        chosenMode = Mode.Lz77CanonicalHuffman;
        outputSize = lzTotal;
        lzSymCodes = buildCanonicalCodes(lzSymLengths);
        lzDistCodes = buildCanonicalCodes(lzDistLengths);
      } else if (huffTotal < originalSize) {
        chosenMode = Mode.CanonicalHuffman;
        outputSize = huffTotal;
        canonicalCodes = buildCanonicalCodes(codeLengths);
      } else {
        chosenMode = Mode.RawStore;
        outputSize = HEADER_SIZE + originalSize;
      }
    }

    // Write 18-byte smart container header using Buffer LE / BigUInt64LE helpers
    const header = Buffer.alloc(HEADER_SIZE);
    MAGIC.copy(header, 0);
    header[4] = FORMAT_VERSION;
    header[5] = chosenMode;
    header.writeBigUInt64LE(BigInt(originalSize), 6);
    header.writeUInt32LE(crc32 >>> 0, 14);
    writeExactSync(outFd, header, HEADER_SIZE);

    if (chosenMode === Mode.RawStore) {
      if (originalSize > 0) {
        let pos = 0;
        while (true) {
          const n = fs.readSync(inFd, chunk, 0, chunk.length, pos);
          if (n === 0) break;
          pos += n;
          writeExactSync(outFd, chunk, n);
        }
      }
    } else if (chosenMode === Mode.RleFastPath) {
      const symBuf = Buffer.from([singleSymbol & 0xff]);
      writeExactSync(outFd, symBuf, 1);
    } else if (chosenMode === Mode.CanonicalHuffman) {
      writeExactSync(outFd, Buffer.from(codeLengths), codeLengths.length);

      const writer = new BitWriter(outFd);
      let pos = 0;
      while (true) {
        const n = fs.readSync(inFd, chunk, 0, chunk.length, pos);
        if (n === 0) break;
        pos += n;
        for (let i = 0; i < n; i++) {
          const sym = chunk[i];
          writer.writeBits(canonicalCodes[sym], codeLengths[sym]);
        }
      }
      writer.flush();
    } else {
      // Mode 0x03: LZ77 + Canonical Huffman
      writeExactSync(outFd, Buffer.from(lzSymLengths), lzSymLengths.length);
      writeExactSync(outFd, Buffer.from(lzDistLengths), lzDistLengths.length);

      let tokReadFd = null;
      try {
        tokReadFd = fs.openSync(tokPath, 'r');
        const tokBuf = Buffer.allocUnsafe(CHUNK_SIZE);
        let tokPos = 0;
        let tokLen = 0;

        const readTokBytes = (dest, count) => {
          let filled = 0;
          while (filled < count) {
            if (tokPos === tokLen) {
              tokLen = fs.readSync(tokReadFd, tokBuf, 0, tokBuf.length, null);
              tokPos = 0;
              if (tokLen === 0) throw new Error('Unexpected EOF reading LZ77 token stream');
            }
            const copy = Math.min(count - filled, tokLen - tokPos);
            tokBuf.copy(dest, filled, tokPos, tokPos + copy);
            tokPos += copy;
            filled += copy;
          }
        };

        const tmp1 = Buffer.allocUnsafe(1);
        const tmp3 = Buffer.allocUnsafe(3);
        const writer = new BitWriter(outFd);

        for (let t = 0; t < lzTokenCount; t++) {
          readTokBytes(tmp1, 1);
          if (tmp1[0] === 0x00) {
            readTokBytes(tmp1, 1);
            const lit = tmp1[0];
            writer.writeBits(lzSymCodes[lit], lzSymLengths[lit]);
          } else {
            readTokBytes(tmp3, 3);
            const len = tmp3[0] + 3;
            const dist = (tmp3[1] | (tmp3[2] << 8)) >>> 0;

            const l = encodeLength(len);
            const d = encodeDistance(dist);

            writer.writeBits(lzSymCodes[l.sym], lzSymLengths[l.sym]);
            if (l.extraBits > 0) writer.writeBits(l.extraVal, l.extraBits);
            writer.writeBits(lzDistCodes[d.sym], lzDistLengths[d.sym]);
            if (d.extraBits > 0) writer.writeBits(d.extraVal, d.extraBits);
          }
        }
        writer.flush();
      } finally {
        closeQuietSync(tokReadFd);
      }
    }

    const elapsedMs = Number((performance.now() - startMs).toFixed(3));
    return {
      modeCode: chosenMode,
      mode: modeToString(chosenMode),
      originalSize,
      outputSize,
      compressedSize: outputSize,
      compressionRatio: computeRatioPercent(originalSize, outputSize),
      uniqueSymbols,
      crc32: formatCrc32Hex(crc32),
      elapsedMs,
    };
  } finally {
    closeQuietSync(inFd);
    closeQuietSync(outFd);
    unlinkQuietSync(tokPath);
  }
}

function decompressFile(inputPath, outputPath) {
  const startMs = performance.now();
  let inFd = null;
  let outFd = null;

  try {
    const stat = fs.statSync(inputPath);
    const compressedSize = stat.size;
    if (compressedSize < HEADER_SIZE) {
      throw new Error('Corrupt container: file smaller than 18-byte header');
    }

    inFd = fs.openSync(inputPath, 'r');
    const header = Buffer.allocUnsafe(HEADER_SIZE);
    readExactSync(inFd, header, HEADER_SIZE);

    if (!header.subarray(0, 4).equals(MAGIC)) {
      throw new Error('Invalid container magic (expected HUFF)');
    }
    if (header[4] !== FORMAT_VERSION) {
      throw new Error('Unsupported container version');
    }

    const mode = header[5];
    if (mode > 0x03) {
      throw new Error('Invalid compression mode in container header');
    }

    const originalSizeBig = header.readBigUInt64LE(6);
    if (originalSizeBig > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error('Container original_size exceeds safe integer range');
    }
    const originalSize = Number(originalSizeBig);
    const expectedCrc32 = header.readUInt32LE(14) >>> 0;

    outFd = fs.openSync(outputPath, 'w');
    const chunk = Buffer.allocUnsafe(CHUNK_SIZE);
    let actualCrc32 = 0;
    let bitReader = null;

    if (mode === Mode.RawStore) {
      let remaining = originalSize;
      while (remaining > 0) {
        const toRead = Math.min(remaining, chunk.length);
        readExactSync(inFd, chunk, toRead);
        writeExactSync(outFd, chunk, toRead);
        actualCrc32 = computeCrc32Update(actualCrc32, chunk, toRead);
        remaining -= toRead;
      }
    } else if (mode === Mode.RleFastPath) {
      if (originalSize === 0) {
        throw new Error('Corrupt RLE container: original_size cannot be 0');
      }
      const symBuf = Buffer.allocUnsafe(1);
      readExactSync(inFd, symBuf, 1);
      chunk.fill(symBuf[0]);

      let remaining = originalSize;
      while (remaining > 0) {
        const toWrite = Math.min(remaining, chunk.length);
        writeExactSync(outFd, chunk, toWrite);
        actualCrc32 = computeCrc32Update(actualCrc32, chunk, toWrite);
        remaining -= toWrite;
      }
    } else if (mode === Mode.CanonicalHuffman) {
      if (originalSize === 0) {
        throw new Error('Corrupt Huffman container: original_size cannot be 0');
      }
      const codeLengthsBuf = Buffer.allocUnsafe(256);
      readExactSync(inFd, codeLengthsBuf, 256);
      const dec = buildDecoderTables(codeLengthsBuf, false);

      const reader = new BitReader(inFd);
      bitReader = reader;
      let remaining = originalSize;
      let outPos = 0;

      while (remaining > 0) {
        const sym = decodeCanonicalSymbol(reader, dec);
        if (sym < 0) {
          throw new Error('Corrupt or truncated Huffman bitstream');
        }
        chunk[outPos++] = sym & 0xff;
        remaining--;
        if (outPos === chunk.length || remaining === 0) {
          writeExactSync(outFd, chunk, outPos);
          actualCrc32 = computeCrc32Update(actualCrc32, chunk, outPos);
          outPos = 0;
        }
      }
    } else {
      // Mode 0x03: LZ77 + Canonical Huffman
      if (originalSize === 0) {
        throw new Error('Corrupt LZ77 container: original_size cannot be 0');
      }
      const symLengthsBuf = Buffer.allocUnsafe(LZ_SYM_ALPHABET);
      const distLengthsBuf = Buffer.allocUnsafe(LZ_DIST_ALPHABET);
      readExactSync(inFd, symLengthsBuf, LZ_SYM_ALPHABET);
      readExactSync(inFd, distLengthsBuf, LZ_DIST_ALPHABET);

      const symDec = buildDecoderTables(symLengthsBuf, false);
      const distDec = buildDecoderTables(distLengthsBuf, true);

      const reader = new BitReader(inFd);
      bitReader = reader;
      const ring = Buffer.alloc(LZ_WINDOW_SIZE);
      let ringPos = 0;
      let outPos = 0;
      let written = 0;

      const emitByte = (b) => {
        ring[ringPos & WINDOW_MASK] = b;
        ringPos++;
        chunk[outPos++] = b;
        written++;
        if (outPos === chunk.length) {
          writeExactSync(outFd, chunk, outPos);
          actualCrc32 = computeCrc32Update(actualCrc32, chunk, outPos);
          outPos = 0;
        }
      };

      while (written < originalSize) {
        const sym = decodeCanonicalSymbol(reader, symDec);
        if (sym < 0) {
          throw new Error('Corrupt or truncated LZ77 symbol bitstream');
        }
        if (sym < 256) {
          emitByte(sym & 0xff);
        } else {
          const lenIdx = sym - 256;
          const lextra = reader.readBits(LEN_EXTRA_BITS[lenIdx]);
          if (lextra < 0) {
            throw new Error('Truncated LZ77 length extra bits');
          }
          const matchLen = LEN_BASE[lenIdx] + lextra;

          const dsym = decodeCanonicalSymbol(reader, distDec);
          if (dsym < 0) {
            throw new Error('Corrupt or truncated LZ77 distance bitstream');
          }
          const dextra = reader.readBits(DIST_EXTRA_BITS[dsym]);
          if (dextra < 0) {
            throw new Error('Truncated LZ77 distance extra bits');
          }
          const matchDist = DIST_BASE[dsym] + dextra;

          if (matchDist === 0 || matchDist > written || matchDist > LZ_MAX_DISTANCE) {
            throw new Error('Invalid LZ77 match distance');
          }
          if (written + matchLen > originalSize) {
            throw new Error('Invalid LZ77 match length exceeds original_size');
          }

          for (let k = 0; k < matchLen; k++) {
            emitByte(ring[(ringPos - matchDist) & WINDOW_MASK]);
          }
        }
      }

      if (outPos > 0) {
        writeExactSync(outFd, chunk, outPos);
        actualCrc32 = computeCrc32Update(actualCrc32, chunk, outPos);
      }
    }

    // Check for unexpected trailing bytes (including bytes buffered ahead inside BitReader)
    if (bitReader ? bitReader.hasTrailingBytes() : fs.readSync(inFd, Buffer.allocUnsafe(1), 0, 1, null) !== 0) {
      throw new Error('Corrupt container: unexpected trailing bytes');
    }

    if ((actualCrc32 >>> 0) !== expectedCrc32) {
      throw new Error('CRC32 mismatch during decompression');
    }

    const elapsedMs = Number((performance.now() - startMs).toFixed(3));
    return {
      modeCode: mode,
      mode: modeToString(mode),
      originalSize,
      outputSize: originalSize,
      compressedSize,
      compressionRatio: computeRatioPercent(originalSize, compressedSize),
      uniqueSymbols: null,
      crc32: formatCrc32Hex(actualCrc32),
      elapsedMs,
    };
  } finally {
    closeQuietSync(inFd);
    closeQuietSync(outFd);
  }
}

module.exports = { compressFile, decompressFile };
