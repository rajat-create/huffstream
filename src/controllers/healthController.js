'use strict';

function createHealthController({ repository, workerPool }) {
  return async function getHealth(_req, res) {
    let dbOk = false;
    try {
      dbOk = await repository.ping();
    } catch (_) {
      dbOk = false;
    }

    const status = dbOk ? 200 : 503;
    res.status(status).json({
      status: dbOk ? 'ok' : 'degraded',
      engine: 'huffstream-node',
      db: repository.client,
      dbConnected: dbOk,
      workerPoolSize: workerPool.size,
      nodeVersion: process.version,
      uptimeSeconds: Math.floor(process.uptime()),
    });
  };
}

module.exports = { createHealthController };
