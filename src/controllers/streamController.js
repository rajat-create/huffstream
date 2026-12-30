'use strict';

const fs = require('node:fs');
const { once } = require('node:events');
const { pipeline } = require('node:stream/promises');
const { AppError } = require('../utils/AppError');

const EXPOSED_HEADERS = [
  'X-Huff-Mode',
  'X-Huff-Mode-Code',
  'X-Original-Size',
  'X-Compressed-Size',
  'X-Output-Size',
  'X-Compression-Ratio',
  'X-Unique-Symbols',
  'X-CRC32',
  'X-Elapsed-Ms',
  'X-Transfer-Id',
  'X-Audit-Status',
  'Content-Disposition',
];

function createStreamController(compressionService) {
  function makeHandler(op) {
    return async function handleStream(req, res) {
      const upload = req.streamedUpload;
      if (!upload) {
        throw AppError.badRequest('Missing uploaded file stream');
      }

      const { outputTemp, outputName, stats, transferId, auditStatus } =
        await compressionService.processStream({
          op,
          inputTemp: upload.inputTemp,
          filename: upload.filename,
        });

      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Length', String(stats.outputSize));
      res.setHeader('Content-Disposition', `attachment; filename="${outputName}"`);
      res.setHeader('X-Huff-Mode', stats.mode);
      res.setHeader('X-Huff-Mode-Code', String(stats.modeCode));
      res.setHeader('X-Original-Size', String(stats.originalSize));
      res.setHeader('X-Compressed-Size', String(stats.compressedSize));
      res.setHeader('X-Output-Size', String(stats.outputSize));
      res.setHeader('X-Compression-Ratio', stats.compressionRatio.toFixed(2));
      if (op === 'compress') {
        res.setHeader('X-Unique-Symbols', String(stats.uniqueSymbols));
      }
      res.setHeader('X-CRC32', stats.crc32);
      res.setHeader('X-Elapsed-Ms', stats.elapsedMs.toFixed(3));
      res.setHeader('X-Audit-Status', auditStatus);
      if (transferId) {
        res.setHeader('X-Transfer-Id', transferId);
      }

      if (stats.outputSize === 0) {
        try {
          res.status(200).end();
        } finally {
          await outputTemp.cleanup();
        }
        return;
      }

      const readStream = fs.createReadStream(outputTemp.path);
      try {
        res.status(200);
        await pipeline(readStream, res);
      } catch (err) {
        // Premature client disconnect is expected when a caller cancels a download
        if (err && err.code !== 'ERR_STREAM_PREMATURE_CLOSE') {
          throw err;
        }
      } finally {
        if (!readStream.closed && !readStream.destroyed) {
          readStream.destroy();
        }
        if (!readStream.closed) {
          await once(readStream, 'close').catch(() => {});
        }
        await outputTemp.cleanup();
      }
    };
  }

  return {
    compress: makeHandler('compress'),
    decompress: makeHandler('decompress'),
  };
}

module.exports = { createStreamController, EXPOSED_HEADERS };
