'use strict';

function createAnalyticsController(analyticsService) {
  return {
    async getSummary(_req, res) {
      const data = await analyticsService.getSummary();
      res.json(data);
    },
  };
}

module.exports = { createAnalyticsController };
