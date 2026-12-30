'use strict';

const express = require('express');

function createAnalyticsRoutes(analyticsController) {
  const router = express.Router();
  router.get('/analytics', analyticsController.getSummary);
  return router;
}

module.exports = { createAnalyticsRoutes };
