'use strict';

const express = require('express');

function createTransferRoutes(transferController) {
  const router = express.Router();
  router.get('/transfers', transferController.list);
  router.get('/transfers/:id', transferController.getById);
  router.patch('/transfers/:id', transferController.updateNote);
  router.delete('/transfers/:id', transferController.remove);
  return router;
}

module.exports = { createTransferRoutes };
