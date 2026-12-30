'use strict';

const path = require('node:path');

const MAX_FILENAME_LEN = 255;

function sanitizeFilename(raw, fallback = 'payload.bin') {
  if (!raw || typeof raw !== 'string') return fallback;
  const base = path.basename(raw.replace(/\\/g, '/'));
  let clean = base.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '');
  if (!clean) return fallback;

  if (clean.length > MAX_FILENAME_LEN) {
    const ext = path.extname(clean).slice(0, 32);
    const stem = clean.slice(0, MAX_FILENAME_LEN - ext.length);
    clean = stem + ext;
  }
  return clean || fallback;
}

function buildDownloadFilename(inputFilename, operation) {
  const safe = sanitizeFilename(inputFilename, operation === 'compress' ? 'payload.bin' : 'payload.huff');
  if (operation === 'compress') {
    return `${safe}.huff`.slice(0, MAX_FILENAME_LEN);
  }
  if (safe.length > 5 && safe.toLowerCase().endsWith('.huff')) {
    return safe.slice(0, -5);
  }
  return `restored_${safe}`.slice(0, MAX_FILENAME_LEN);
}

module.exports = { sanitizeFilename, buildDownloadFilename };
