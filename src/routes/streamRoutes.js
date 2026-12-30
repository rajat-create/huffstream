'use strict';

const express = require('express');
const { createUploadStreamMiddleware } = require('../middleware/uploadStream');

function createStreamRoutes({ streamController, tempDir, maxUploadBytes }) {
  const router = express.Router();
  const uploadCompress = createUploadStreamMiddleware({
    tempDir,
    maxUploadBytes,
    defaultFilename: 'payload.bin',
  });
  const uploadDecompress = createUploadStreamMiddleware({
    tempDir,
    maxUploadBytes,
    defaultFilename: 'payload.huff',
  });

  router.post('/compress', uploadCompress, streamController.compress);
  router.post('/decompress', uploadDecompress, streamController.decompress);
  return router;
}

module.exports = { createStreamRoutes };
