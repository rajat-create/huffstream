'use strict';

const { AppError } = require('./AppError');

const MAX_SEARCH_LENGTH = 100;

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeSearchQuery(raw) {
  if (raw === undefined || raw === null) return '';
  const trimmed = String(raw).trim();
  if (trimmed.length > MAX_SEARCH_LENGTH) {
    throw AppError.badRequest(`Search query must be at most ${MAX_SEARCH_LENGTH} characters`);
  }
  return trimmed;
}

module.exports = { MAX_SEARCH_LENGTH, escapeRegex, normalizeSearchQuery };
