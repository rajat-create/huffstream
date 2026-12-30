'use strict';

const fs = require('node:fs');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const { createRequestLogger } = require('./middleware/requestLogger');
const { notFoundHandler, errorHandler } = require('./middleware/errorHandler');
const { CompressionService } = require('./services/compressionService');
const { TransferService } = require('./services/transferService');
const { AnalyticsService } = require('./services/analyticsService');
const { createHealthController } = require('./controllers/healthController');
const { createStreamController, EXPOSED_HEADERS } = require('./controllers/streamController');
const { createTransferController } = require('./controllers/transferController');
const { createAnalyticsController } = require('./controllers/analyticsController');
const { createApiRouter } = require('./routes');

function createApp({ config, repository, workerPool, enableRequestLog = true }) {
  fs.mkdirSync(config.tempDir, { recursive: true });

  const app = express();

  app.use(
    helmet({
      // Preserve inline SVG favicon and local dashboard assets cleanly
      contentSecurityPolicy: false,
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    })
  );

  app.use(
    cors({
      origin: config.corsOrigin === '*' ? '*' : config.corsOrigin.split(',').map((s) => s.trim()),
      exposedHeaders: EXPOSED_HEADERS,
    })
  );

  app.use(createRequestLogger({ enabled: enableRequestLog }));

  // Parse JSON strictly for API CRUD routes (streaming upload routes bypass JSON parsing)
  app.use('/api/transfers', express.json({ limit: '64kb' }));

  const compressionService = new CompressionService({
    workerPool,
    repository,
    tempDir: config.tempDir,
    strictAuditPersist: config.strictAuditPersist,
  });
  const transferService = new TransferService(repository);
  const analyticsService = new AnalyticsService(repository);

  const apiRouter = createApiRouter({
    healthController: createHealthController({ repository, workerPool }),
    streamController: createStreamController(compressionService),
    transferController: createTransferController(transferService),
    analyticsController: createAnalyticsController(analyticsService),
    tempDir: config.tempDir,
    maxUploadBytes: config.maxUploadBytes,
  });

  app.use('/api', apiRouter);

  if (config.webDir && fs.existsSync(config.webDir)) {
    app.use(express.static(config.webDir));
  }

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

module.exports = { createApp };
