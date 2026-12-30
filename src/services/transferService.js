'use strict';

const { AppError } = require('../utils/AppError');
const { normalizeSearchQuery } = require('../utils/regex');

const MAX_NOTE_LENGTH = 500;
const VALID_OPERATIONS = new Set(['compress', 'decompress']);

class TransferService {
  constructor(repository) {
    this.repository = repository;
  }

  async list(query = {}) {
    const q = normalizeSearchQuery(query.q);

    let operation;
    if (query.operation !== undefined && query.operation !== '') {
      const op = String(query.operation).trim().toLowerCase();
      if (!VALID_OPERATIONS.has(op)) {
        throw AppError.badRequest('Invalid operation filter (expected "compress" or "decompress")');
      }
      operation = op;
    }

    let mode;
    if (query.mode !== undefined && query.mode !== '') {
      const parsed = Number.parseInt(String(query.mode), 10);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 3) {
        throw AppError.badRequest('Invalid mode filter (expected integer 0..3)');
      }
      mode = parsed;
    }

    let limit = 50;
    if (query.limit !== undefined && query.limit !== '') {
      const parsed = Number.parseInt(String(query.limit), 10);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
        throw AppError.badRequest('Invalid limit (expected integer 1..100)');
      }
      limit = parsed;
    }

    let offset = 0;
    if (query.offset !== undefined && query.offset !== '') {
      const parsed = Number.parseInt(String(query.offset), 10);
      if (!Number.isInteger(parsed) || parsed < 0) {
        throw AppError.badRequest('Invalid offset (expected non-negative integer)');
      }
      offset = parsed;
    }

    return this.repository.list({ q, operation, mode, limit, offset });
  }

  async getById(id) {
    const item = await this.repository.findById(id);
    if (!item) {
      throw AppError.notFound(`Transfer "${id}" not found`);
    }
    return item;
  }

  async updateNote(id, body) {
    if (!body || typeof body !== 'object' || typeof body.note !== 'string') {
      throw AppError.badRequest('Request body must contain a string "note" field');
    }
    const trimmed = body.note.trim();
    if (trimmed.length > MAX_NOTE_LENGTH) {
      throw AppError.badRequest(`Note must be at most ${MAX_NOTE_LENGTH} characters`);
    }
    const updated = await this.repository.updateNote(id, trimmed);
    if (!updated) {
      throw AppError.notFound(`Transfer "${id}" not found`);
    }
    return updated;
  }

  async remove(id) {
    const deleted = await this.repository.remove(id);
    if (!deleted) {
      throw AppError.notFound(`Transfer "${id}" not found`);
    }
    return { deleted: true, id: String(id) };
  }
}

module.exports = { TransferService, MAX_NOTE_LENGTH };
