'use strict';

const { parentPort } = require('node:worker_threads');
const { compressFile, decompressFile } = require('./huffEngine');

parentPort.on('message', (job) => {
  const { id, op, inputPath, outputPath } = job;
  try {
    let stats;
    if (op === 'compress') {
      stats = compressFile(inputPath, outputPath);
    } else if (op === 'decompress') {
      stats = decompressFile(inputPath, outputPath);
    } else {
      throw new Error(`Unknown engine operation: ${op}`);
    }
    parentPort.postMessage({ id, ok: true, stats });
  } catch (err) {
    parentPort.postMessage({
      id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
});
