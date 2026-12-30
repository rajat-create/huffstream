'use strict';

const fs = require('node:fs');
const { once } = require('node:events');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const Busboy = require('busboy');
const { AppError } = require('../utils/AppError');
const { sanitizeFilename } = require('../utils/filename');
const { createTempFile } = require('../utils/tempFile');

async function destroyAndAwaitClose(stream) {
  if (!stream) return;
  if (!stream.closed && !stream.destroyed) {
    stream.destroy();
  }
  if (!stream.closed) {
    await once(stream, 'close').catch(() => {});
  }
}

function createByteLimitTransform(maxUploadBytes, onBytes) {
  let received = 0;
  return new Transform({
    transform(chunk, _encoding, callback) {
      received += chunk.length;
      if (received > maxUploadBytes) {
        callback(
          AppError.payloadTooLarge(
            `Uploaded file exceeds maximum allowed size (${maxUploadBytes} bytes)`
          )
        );
        return;
      }
      if (onBytes) onBytes(chunk.length);
      callback(null, chunk);
    },
  });
}

function createUploadStreamMiddleware({ tempDir, maxUploadBytes, defaultFilename = 'payload.bin' }) {
  return async function uploadStream(req, _res, next) {
    const declaredLength = Number.parseInt(req.headers['content-length'] || '', 10);
    // Allow small multipart header overhead before exact fileSize enforcement inside busboy
    const isMultipart = String(req.headers['content-type'] || '')
      .toLowerCase()
      .includes('multipart/form-data');

    if (!isMultipart && Number.isFinite(declaredLength) && declaredLength > maxUploadBytes) {
      next(
        AppError.payloadTooLarge(
          `Uploaded file exceeds maximum allowed size (${maxUploadBytes} bytes)`
        )
      );
      return;
    }

    const inputTemp = createTempFile(tempDir, '.upload');
    let activeWriteStream = null;

    try {
      if (isMultipart) {
        let busboy;
        try {
          busboy = Busboy({
            headers: req.headers,
            limits: {
              fileSize: maxUploadBytes,
              files: 1,
            },
          });
        } catch (err) {
          throw AppError.badRequest(`Invalid multipart/form-data headers: ${err.message}`);
        }

        let captured = false;
        let truncated = false;
        let filename = defaultFilename;
        let bytesReceived = 0;
        let writePromise = null;
        let writeError = null;
        let requestError = null;

        busboy.on('file', (fieldName, fileStream, info) => {
          if (captured || (!info?.filename && fieldName !== 'file')) {
            fileStream.resume();
            return;
          }
          captured = true;
          filename = sanitizeFilename(info?.filename || '', defaultFilename);

          const writeStream = fs.createWriteStream(inputTemp.path);
          activeWriteStream = writeStream;

          const limitError = AppError.payloadTooLarge(
            `Uploaded file exceeds maximum allowed size (${maxUploadBytes} bytes)`
          );

          fileStream.on('limit', () => {
            truncated = true;
            // Destroy both the part stream and busboy so pipeline(req, busboy) aborts immediately
            // instead of draining gigabytes or deadlocking waiting for the closing boundary.
            if (!fileStream.destroyed) fileStream.destroy(limitError);
            if (!busboy.destroyed) busboy.destroy(limitError);
          });

          const counter = createByteLimitTransform(maxUploadBytes, (len) => {
            bytesReceived += len;
          });

          writePromise = pipeline(fileStream, counter, writeStream).catch((err) => {
            writeError = err;
            if (!busboy.destroyed) busboy.destroy(err);
          });
        });

        try {
          await pipeline(req, busboy);
        } catch (err) {
          requestError = err;
        }

        if (writePromise) {
          await writePromise;
        }

        if (truncated) {
          throw AppError.payloadTooLarge(
            `Uploaded file exceeds maximum allowed size (${maxUploadBytes} bytes)`
          );
        }
        if (writeError) {
          throw writeError;
        }
        if (requestError) {
          throw requestError;
        }
        if (!captured) {
          throw AppError.badRequest('No file part found in multipart/form-data request');
        }

        req.streamedUpload = {
          inputTemp,
          filename,
          bytesReceived,
        };
      } else {
        const writeStream = fs.createWriteStream(inputTemp.path);
        activeWriteStream = writeStream;
        let bytesReceived = 0;

        const byteLimit = createByteLimitTransform(maxUploadBytes, (len) => {
          bytesReceived += len;
        });

        await pipeline(req, byteLimit, writeStream);

        const headerName = req.headers['x-file-name'];
        req.streamedUpload = {
          inputTemp,
          filename: sanitizeFilename(
            typeof headerName === 'string' ? headerName : '',
            defaultFilename
          ),
          bytesReceived,
        };
      }

      next();
    } catch (err) {
      await destroyAndAwaitClose(activeWriteStream);
      await inputTemp.cleanup();
      if (err instanceof AppError) {
        if (err.statusCode === 413) {
          _res.setHeader('Connection', 'close');
        }
        next(err);
      } else {
        next(AppError.badRequest(err?.message || 'Failed while streaming upload'));
      }
    }
  };
}

module.exports = { createUploadStreamMiddleware, createByteLimitTransform };
