'use strict';

const http = require('node:http');
const { loadConfig } = require('./config/env');
const { createDatabaseAdapter } = require('./repositories');
const { WorkerPool } = require('./engine/workerPool');
const { createApp } = require('./app');

async function start() {
  const config = loadConfig();
  const dbAdapter = await createDatabaseAdapter(config);
  const workerPool = new WorkerPool(config.workerPoolSize);

  const app = createApp({
    config,
    repository: dbAdapter.repository,
    workerPool,
  });

  const server = http.createServer(app);
  server.requestTimeout = 120_000;
  server.headersTimeout = 60_000;

  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[server] Received ${signal}. Shutting down gracefully...`);

    server.close(async () => {
      try {
        await workerPool.close();
        await dbAdapter.close();
        console.log('[server] Shutdown complete.');
        process.exit(0);
      } catch (err) {
        console.error('[server] Error during shutdown:', err);
        process.exit(1);
      }
    });

    // Force-exit fallback if keep-alive connections linger
    setTimeout(() => process.exit(1), 10_000).unref();
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  server.listen(config.port, config.host, () => {
    console.log(
      `HuffStream Node.js server listening on http://${config.host}:${config.port} ` +
        `(db=${dbAdapter.client}, workers=${workerPool.size}, temp_dir=${config.tempDir})`
    );
  });
}

start().catch((err) => {
  console.error('[startup] Failed to start HuffStream server:', err);
  process.exit(1);
});
