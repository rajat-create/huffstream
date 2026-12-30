'use strict';

const { pingSqlite } = require('../db/sqlite');

function escapeLike(value) {
  return value.replace(/[\\%_]/g, '\\$&');
}

function serializeRow(row) {
  if (!row) return null;
  return {
    id: String(row.id),
    operation: row.operation,
    filename: row.filename,
    mode_code: row.mode_code,
    mode_name: row.mode_name,
    original_size: row.original_size,
    output_size: row.output_size,
    compression_ratio: row.compression_ratio,
    unique_symbols: row.unique_symbols ?? null,
    crc32: row.crc32,
    elapsed_ms: row.elapsed_ms,
    note: row.note || '',
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function parseSqliteId(rawId) {
  if (!/^\d+$/.test(String(rawId))) {
    return null;
  }
  const num = Number.parseInt(rawId, 10);
  if (!Number.isSafeInteger(num) || num <= 0) return null;
  return num;
}

class SqliteTransferRepository {
  constructor(db) {
    this.db = db;
    this.client = 'sqlite';
  }

  async create(payload) {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      INSERT INTO transfers (
        operation, filename, filename_lower, mode_code, mode_name,
        original_size, output_size, compression_ratio, unique_symbols,
        crc32, elapsed_ms, note, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const info = stmt.run(
      payload.operation,
      payload.filename,
      payload.filename.toLowerCase(),
      payload.mode_code,
      payload.mode_name,
      payload.original_size,
      payload.output_size,
      payload.compression_ratio,
      payload.unique_symbols ?? null,
      payload.crc32,
      payload.elapsed_ms,
      payload.note || '',
      now,
      now
    );

    const row = this.db.prepare('SELECT * FROM transfers WHERE id = ?').get(Number(info.lastInsertRowid));
    return serializeRow(row);
  }

  async list({ q = '', operation, mode, limit = 50, offset = 0 } = {}) {
    const clauses = [];
    const params = [];

    if (operation) {
      clauses.push('operation = ?');
      params.push(operation);
    }
    if (mode !== undefined) {
      clauses.push('mode_code = ?');
      params.push(mode);
    }
    if (q) {
      const lowerPrefix = `${escapeLike(q.toLowerCase())}%`;
      if (/^0x/i.test(q)) {
        const crcPrefix = `${escapeLike(q.toUpperCase().replace(/^0X/, '0x'))}%`;
        clauses.push("(crc32 LIKE ? ESCAPE '\\' OR filename_lower LIKE ? ESCAPE '\\')");
        params.push(crcPrefix, lowerPrefix);
      } else {
        clauses.push("filename_lower LIKE ? ESCAPE '\\'");
        params.push(lowerPrefix);
      }
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const countRow = this.db.prepare(`SELECT COUNT(*) AS total FROM transfers ${where}`).get(...params);
    const rows = this.db
      .prepare(`SELECT * FROM transfers ${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset);

    return {
      items: rows.map(serializeRow),
      total: countRow ? countRow.total : 0,
      limit,
      offset,
    };
  }

  async findById(id) {
    const numId = parseSqliteId(id);
    if (numId === null) {
      const err = new Error('Invalid transfer id');
      err.name = 'CastError';
      err.kind = 'Integer';
      err.value = id;
      throw err;
    }
    const row = this.db.prepare('SELECT * FROM transfers WHERE id = ?').get(numId);
    return serializeRow(row);
  }

  async updateNote(id, note) {
    const numId = parseSqliteId(id);
    if (numId === null) {
      const err = new Error('Invalid transfer id');
      err.name = 'CastError';
      err.kind = 'Integer';
      err.value = id;
      throw err;
    }
    const now = new Date().toISOString();
    const info = this.db
      .prepare('UPDATE transfers SET note = ?, updated_at = ? WHERE id = ?')
      .run(note, now, numId);
    if (info.changes === 0) return null;
    const row = this.db.prepare('SELECT * FROM transfers WHERE id = ?').get(numId);
    return serializeRow(row);
  }

  async remove(id) {
    const numId = parseSqliteId(id);
    if (numId === null) {
      const err = new Error('Invalid transfer id');
      err.name = 'CastError';
      err.kind = 'Integer';
      err.value = id;
      throw err;
    }
    const info = this.db.prepare('DELETE FROM transfers WHERE id = ?').run(numId);
    return info.changes > 0;
  }

  async getAnalytics() {
    const summaryRow = this.db
      .prepare(`
        SELECT
          COUNT(*) AS totalRuns,
          COALESCE(SUM(CASE WHEN operation = 'compress' THEN 1 ELSE 0 END), 0) AS compressRuns,
          COALESCE(SUM(CASE WHEN operation = 'decompress' THEN 1 ELSE 0 END), 0) AS decompressRuns,
          COALESCE(SUM(CASE WHEN operation = 'compress' THEN original_size ELSE 0 END), 0) AS totalOriginalBytes,
          COALESCE(SUM(CASE WHEN operation = 'compress' THEN output_size ELSE 0 END), 0) AS totalOutputBytes,
          COALESCE(SUM(CASE WHEN operation = 'compress' AND original_size > output_size THEN original_size - output_size ELSE 0 END), 0) AS totalBytesSaved,
          COALESCE(AVG(compression_ratio), 0) AS avgCompressionRatio
        FROM transfers
      `)
      .get();

    const byModeRows = this.db
      .prepare(`
        SELECT
          mode_code,
          mode_name,
          COUNT(*) AS count,
          ROUND(AVG(compression_ratio), 2) AS avgRatio
        FROM transfers
        GROUP BY mode_code, mode_name
        ORDER BY mode_code ASC
      `)
      .all();

    const recentRows = this.db
      .prepare('SELECT * FROM transfers ORDER BY created_at DESC, id DESC LIMIT 12')
      .all();

    return {
      summary: {
        totalRuns: summaryRow?.totalRuns || 0,
        compressRuns: summaryRow?.compressRuns || 0,
        decompressRuns: summaryRow?.decompressRuns || 0,
        totalOriginalBytes: summaryRow?.totalOriginalBytes || 0,
        totalOutputBytes: summaryRow?.totalOutputBytes || 0,
        totalBytesSaved: summaryRow?.totalBytesSaved || 0,
        avgCompressionRatio: Number((summaryRow?.avgCompressionRatio || 0).toFixed(2)),
      },
      byMode: byModeRows.map((r) => ({
        mode_code: r.mode_code,
        mode_name: r.mode_name,
        count: r.count,
        avgRatio: Number((r.avgRatio || 0).toFixed(2)),
      })),
      // Reverse newest-12 so chart renders chronologically left -> right
      recent: recentRows.map(serializeRow).reverse(),
    };
  }

  async ping() {
    return pingSqlite(this.db);
  }
}

module.exports = { SqliteTransferRepository };
