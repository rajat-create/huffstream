'use strict';

const express = require('express');
const { createHealthRoutes } = require('./healthRoutes');
const { createStreamRoutes } = require('./streamRoutes');
const { createTransferRoutes } = require('./transferRoutes');
const { createAnalyticsRoutes } = require('./analyticsRoutes');

function createApiRouter({
  healthController,
  streamController,
  transferController,
  analyticsController,
  tempDir,
  maxUploadBytes,
}) {
  const router = express.Router();
  router.use(createHealthRoutes(healthController));
  router.use(createStreamRoutes({ streamController, tempDir, maxUploadBytes }));
  router.use(createTransferRoutes(transferController));
  router.use(createAnalyticsRoutes(analyticsController));
  return router;
}

module.exports = { createApiRouter };
