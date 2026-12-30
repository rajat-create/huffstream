'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const SCHEMA_SQL = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');

function openSqlite(dbPath) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA_SQL);
  return db;
}

function pingSqlite(db) {
  const row = db.prepare('SELECT 1 AS ok').get();
  return Boolean(row && row.ok === 1);
}

function closeSqlite(db) {
  if (db && typeof db.close === 'function') {
    db.close();
  }
}

module.exports = { openSqlite, pingSqlite, closeSqlite };
