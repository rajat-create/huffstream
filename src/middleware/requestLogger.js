'use strict';

const { performance } = require('node:perf_hooks');

function createRequestLogger({ enabled = true } = {}) {
  return function requestLogger(req, res, next) {
    if (!enabled) return next();
    const start = performance.now();
    res.on('finish', () => {
      const ms = (performance.now() - start).toFixed(1);
      console.log(`[http] ${req.method} ${req.originalUrl} ${res.statusCode} ${ms}ms`);
    });
    next();
  };
}

module.exports = { createRequestLogger };
