'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const RETRYABLE_UNLINK_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function unlinkSafe(filePath, maxAttempts = 5) {
  if (!filePath) return;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await fs.promises.unlink(filePath);
      return;
    } catch (err) {
      if (err && err.code === 'ENOENT') return;
      if (err && RETRYABLE_UNLINK_CODES.has(err.code) && attempt < maxAttempts) {
        await delay(25 * attempt);
        continue;
      }
      throw err;
    }
  }
}

function createTempFile(tempDir, extension = '.tmp') {
  fs.mkdirSync(tempDir, { recursive: true });
  const ext = extension.startsWith('.') ? extension : `.${extension}`;
  const filePath = path.join(tempDir, `${crypto.randomUUID()}${ext}`);
  let cleaned = false;

  return {
    path: filePath,
    async cleanup() {
      if (cleaned) return;
      cleaned = true;
      await unlinkSafe(filePath);
    },
  };
}

module.exports = { createTempFile, unlinkSafe };
