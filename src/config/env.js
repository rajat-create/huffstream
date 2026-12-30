'use strict';

const os = require('node:os');
const path = require('node:path');
const dotenv = require('dotenv');

dotenv.config();

const ROOT_DIR = path.resolve(__dirname, '../..');

function parsePositiveInt(raw, fallback, name) {
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid ${name}: expected a positive integer, got "${raw}"`);
  }
  return parsed;
}

function parseBool(raw, fallback) {
  if (raw === undefined || raw === '') return fallback;
  const normalized = String(raw).trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') return true;
  if (normalized === 'false' || normalized === '0') return false;
  throw new Error(`Invalid boolean value "${raw}" (expected true/false)`);
}

function loadConfig(overrides = {}) {
  const env = { ...process.env, ...overrides };
  const dbClient = String(env.DB_CLIENT || 'mongodb').trim().toLowerCase();

  if (dbClient !== 'mongodb' && dbClient !== 'sqlite') {
    throw new Error(`Invalid DB_CLIENT "${dbClient}". Expected "mongodb" or "sqlite".`);
  }

  const mongoUri = env.MONGO_URI || (dbClient === 'mongodb' ? 'mongodb://127.0.0.1:27017/huffstream' : '');
  if (dbClient === 'mongodb' && !mongoUri) {
    throw new Error('MONGO_URI is required when DB_CLIENT=mongodb');
  }

  const defaultPoolSize = Math.min(4, Math.max(2, (os.availableParallelism ? os.availableParallelism() : 2) - 1));

  return {
    host: env.HOST || '127.0.0.1',
    port: parsePositiveInt(env.PORT, 8080, 'PORT'),
    dbClient,
    mongoUri,
    dbPath: path.resolve(ROOT_DIR, env.DB_PATH || './data/huffstream.db'),
    tempDir: path.resolve(ROOT_DIR, env.TEMP_DIR || './temp'),
    webDir: path.resolve(ROOT_DIR, env.WEB_DIR || './web'),
    maxUploadBytes: parsePositiveInt(env.MAX_UPLOAD_BYTES, 100 * 1024 * 1024, 'MAX_UPLOAD_BYTES'),
    workerPoolSize: parsePositiveInt(env.WORKER_POOL_SIZE, defaultPoolSize, 'WORKER_POOL_SIZE'),
    corsOrigin: env.CORS_ORIGIN || '*',
    strictAuditPersist: parseBool(env.STRICT_AUDIT_PERSIST, false),
  };
}

module.exports = { loadConfig, ROOT_DIR };
