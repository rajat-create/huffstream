'use strict';

const { MAX_CODE_BITS } = require('./constants');

const KRAFT_TARGET = 1n << BigInt(MAX_CODE_BITS);

// Deterministic binary min-heap matching C++ std::priority_queue tie-breaking:
// (freq asc, minSymbol asc, nodeIndex asc)
class ArenaMinHeap {
  constructor(arena) {
    this.arena = arena;
    this.items = [];
  }

  get size() {
    return this.items.length;
  }

  push(nodeIdx) {
    const items = this.items;
    items.push(nodeIdx);
    this._siftUp(items.length - 1);
  }

  pop() {
    const items = this.items;
    const top = items[0];
    const last = items.pop();
    if (items.length > 0) {
      items[0] = last;
      this._siftDown(0);
    }
    return top;
  }

  _less(a, b) {
    const na = this.arena[a];
    const nb = this.arena[b];
    if (na.freq !== nb.freq) return na.freq < nb.freq;
    if (na.minSymbol !== nb.minSymbol) return na.minSymbol < nb.minSymbol;
    return a < b;
  }

  _siftUp(i) {
    const items = this.items;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!this._less(items[i], items[p])) break;
      const tmp = items[i];
      items[i] = items[p];
      items[p] = tmp;
      i = p;
    }
  }

  _siftDown(i) {
    const items = this.items;
    const n = items.length;
    while (true) {
      let best = i;
      const left = (i << 1) + 1;
      const right = left + 1;
      if (left < n && this._less(items[left], items[best])) best = left;
      if (right < n && this._less(items[right], items[best])) best = right;
      if (best === i) break;
      const tmp = items[i];
      items[i] = items[best];
      items[best] = tmp;
      i = best;
    }
  }
}

function computeCodeLengths(freq, alphabetSize) {
  const outLengths = new Uint8Array(alphabetSize);
  const arena = new Array(2 * alphabetSize - 1);
  let nodeCount = 0;
  const activeIndices = [];

  for (let s = 0; s < alphabetSize; s++) {
    if (freq[s] > 0) {
      const idx = nodeCount++;
      arena[idx] = {
        freq: freq[s],
        left: -1,
        right: -1,
        minSymbol: s,
        symbol: s,
        isLeaf: true,
      };
      activeIndices.push(idx);
    }
  }

  // Explicit 0-symbol and 1-symbol guards (exact parity with huff_engine.cpp)
  if (activeIndices.length === 0) {
    return outLengths;
  }
  if (activeIndices.length === 1) {
    outLengths[arena[activeIndices[0]].symbol] = 1;
    return outLengths;
  }

  const heap = new ArenaMinHeap(arena);
  for (let i = 0; i < activeIndices.length; i++) {
    heap.push(activeIndices[i]);
  }

  while (heap.size > 1) {
    const left = heap.pop();
    const right = heap.pop();
    const parent = nodeCount++;
    arena[parent] = {
      freq: arena[left].freq + arena[right].freq,
      left,
      right,
      minSymbol: Math.min(arena[left].minSymbol, arena[right].minSymbol),
      symbol: 0,
      isLeaf: false,
    };
    heap.push(parent);
  }

  const root = heap.pop();
  const rawDepths = new Uint16Array(alphabetSize);
  let maxDepth = 0;

  // Iterative DFS traversal (no recursion stack overflow)
  const stack = [{ idx: root, depth: 0 }];
  while (stack.length > 0) {
    const { idx, depth } = stack.pop();
    const node = arena[idx];
    if (node.isLeaf) {
      rawDepths[node.symbol] = depth;
      if (depth > maxDepth) maxDepth = depth;
    } else {
      if (node.right >= 0) stack.push({ idx: node.right, depth: depth + 1 });
      if (node.left >= 0) stack.push({ idx: node.left, depth: depth + 1 });
    }
  }

  if (maxDepth <= MAX_CODE_BITS) {
    for (let s = 0; s < alphabetSize; s++) {
      outLengths[s] = rawDepths[s];
    }
    return outLengths;
  }

  // Length-limiting via Kraft inequality redistribution using BigInt strictly here
  const blCount = new Uint32Array(MAX_CODE_BITS + 1);
  const activeSymbols = [];
  for (let s = 0; s < alphabetSize; s++) {
    if (freq[s] > 0) {
      const clamped = Math.min(rawDepths[s], MAX_CODE_BITS);
      blCount[clamped]++;
      activeSymbols.push(s);
    }
  }

  let kraft = 0n;
  for (let l = 1; l <= MAX_CODE_BITS; l++) {
    kraft += BigInt(blCount[l]) * (1n << BigInt(MAX_CODE_BITS - l));
  }

  while (kraft > KRAFT_TARGET) {
    let l = MAX_CODE_BITS - 1;
    while (l >= 1 && blCount[l] === 0) {
      l--;
    }
    blCount[l]--;
    blCount[l + 1]++;
    kraft -= 1n << BigInt(MAX_CODE_BITS - l - 1);
  }

  for (let l = MAX_CODE_BITS; l >= 2; l--) {
    const gain = 1n << BigInt(MAX_CODE_BITS - l);
    while (blCount[l] > 0 && kraft + gain <= KRAFT_TARGET) {
      blCount[l]--;
      blCount[l - 1]++;
      kraft += gain;
    }
  }

  activeSymbols.sort((a, b) => {
    if (freq[a] !== freq[b]) return freq[b] - freq[a];
    return a - b;
  });

  let symIdx = 0;
  for (let l = 1; l <= MAX_CODE_BITS; l++) {
    for (let c = 0; c < blCount[l]; c++) {
      outLengths[activeSymbols[symIdx++]] = l;
    }
  }

  return outLengths;
}

function buildCanonicalCodes(codeLengths) {
  const alphabetSize = codeLengths.length;
  const outCodes = new Uint32Array(alphabetSize);
  const blCount = new Uint32Array(MAX_CODE_BITS + 1);

  for (let s = 0; s < alphabetSize; s++) {
    if (codeLengths[s] > 0) blCount[codeLengths[s]]++;
  }

  const nextCode = new Array(MAX_CODE_BITS + 1).fill(0);
  let code = 0;
  for (let bits = 1; bits <= MAX_CODE_BITS; bits++) {
    code = (code + blCount[bits - 1]) * 2;
    nextCode[bits] = code;
  }

  for (let s = 0; s < alphabetSize; s++) {
    const len = codeLengths[s];
    if (len > 0) {
      outCodes[s] = nextCode[len] >>> 0;
      nextCode[len] += 1;
    }
  }

  return outCodes;
}

function buildDecoderTables(codeLengths, allowEmpty = false) {
  const alphabetSize = codeLengths.length;
  const count = new Uint32Array(MAX_CODE_BITS + 1);
  const firstCode = new Float64Array(MAX_CODE_BITS + 1);
  const symbolOffset = new Uint16Array(MAX_CODE_BITS + 1);
  const sortedSymbols = new Uint16Array(alphabetSize);

  let kraft = 0n;
  let totalSymbols = 0;

  for (let s = 0; s < alphabetSize; s++) {
    const len = codeLengths[s];
    if (len > MAX_CODE_BITS) {
      throw new Error('Corrupt canonical codebook: code length exceeds 32 bits');
    }
    if (len > 0) {
      count[len]++;
      totalSymbols++;
      kraft += 1n << BigInt(MAX_CODE_BITS - len);
    }
  }

  if (totalSymbols === 0) {
    if (allowEmpty) {
      return { firstCode, count, symbolOffset, sortedSymbols, empty: true };
    }
    throw new Error('Corrupt canonical codebook: empty symbol table');
  }

  if (kraft > KRAFT_TARGET) {
    throw new Error('Corrupt canonical codebook: invalid Kraft sum');
  }

  let code = 0;
  let offset = 0;
  for (let len = 1; len <= MAX_CODE_BITS; len++) {
    code = (code + count[len - 1]) * 2;
    firstCode[len] = code;
    symbolOffset[len] = offset;
    offset += count[len];
  }

  const writePos = Uint16Array.from(symbolOffset);
  for (let s = 0; s < alphabetSize; s++) {
    const len = codeLengths[s];
    if (len > 0) {
      sortedSymbols[writePos[len]++] = s;
    }
  }

  return { firstCode, count, symbolOffset, sortedSymbols, empty: false };
}

function decodeCanonicalSymbol(reader, dec) {
  if (dec.empty) return -1;
  reader.refillForSymbol();
  // Use standard JS Number (exact integer up to 2^53) so 32-bit codes never go negative
  let code = 0;

  for (let len = 1; len <= MAX_CODE_BITS; len++) {
    const bit = reader.readBit();
    if (bit < 0) return -1;
    code = code * 2 + bit;
    const cnt = dec.count[len];
    if (cnt > 0 && code >= dec.firstCode[len]) {
      const idx = code - dec.firstCode[len];
      if (idx < cnt) {
        return dec.sortedSymbols[dec.symbolOffset[len] + idx];
      }
    }
  }
  return -1;
}

module.exports = {
  computeCodeLengths,
  buildCanonicalCodes,
  buildDecoderTables,
  decodeCanonicalSymbol,
};
