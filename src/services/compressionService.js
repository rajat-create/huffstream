'use strict';

const { AppError } = require('../utils/AppError');
const { createTempFile } = require('../utils/tempFile');
const { buildDownloadFilename } = require('../utils/filename');

class CompressionService {
  constructor({ workerPool, repository, tempDir, strictAuditPersist = false }) {
    this.workerPool = workerPool;
    this.repository = repository;
    this.tempDir = tempDir;
    this.strictAuditPersist = strictAuditPersist;
  }

  async processStream({ op, inputTemp, filename }) {
    const outputExt = op === 'compress' ? '.huff' : '.dec';
    const outputTemp = createTempFile(this.tempDir, outputExt);

    let stats;
    try {
      try {
        stats = await this.workerPool.run(op, inputTemp.path, outputTemp.path);
      } catch (err) {
        await outputTemp.cleanup();
        throw AppError.badRequest(err instanceof Error ? err.message : 'Stream processing failed');
      }
    } finally {
      // Input upload file is no longer needed once worker finishes or fails
      await inputTemp.cleanup();
    }

    let transferId = null;
    let auditStatus = 'ok';

    try {
      const saved = await this.repository.create({
        operation: op,
        filename,
        mode_code: stats.modeCode,
        mode_name: stats.mode,
        original_size: stats.originalSize,
        output_size: stats.outputSize,
        compression_ratio: stats.compressionRatio,
        unique_symbols: op === 'compress' ? stats.uniqueSymbols : null,
        crc32: stats.crc32,
        elapsed_ms: stats.elapsedMs,
        note: '',
      });
      transferId = saved.id;
    } catch (err) {
      if (this.strictAuditPersist) {
        await outputTemp.cleanup();
        throw AppError.serviceUnavailable(`Failed to persist transfer audit record: ${err.message}`);
      }
      auditStatus = 'skipped';
      console.error(`[audit] Failed to persist ${op} transfer (${filename}): ${err.message}`);
    }

    return {
      outputTemp,
      outputName: buildDownloadFilename(filename, op),
      stats,
      transferId,
      auditStatus,
    };
  }
}

module.exports = { CompressionService };
