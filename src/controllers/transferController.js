'use strict';

function createTransferController(transferService) {
  return {
    async list(req, res) {
      const result = await transferService.list(req.query);
      res.json(result);
    },
    async getById(req, res) {
      const item = await transferService.getById(req.params.id);
      res.json(item);
    },
    async updateNote(req, res) {
      const item = await transferService.updateNote(req.params.id, req.body);
      res.json(item);
    },
    async remove(req, res) {
      const result = await transferService.remove(req.params.id);
      res.json(result);
    },
  };
}

module.exports = { createTransferController };
