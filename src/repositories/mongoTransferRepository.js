'use strict';

const mongoose = require('mongoose');
const { Transfer } = require('../models/transferModel');
const { escapeRegex } = require('../utils/regex');

function normalizeSummary(raw) {
  if (!raw) {
    return {
      totalRuns: 0,
      compressRuns: 0,
      decompressRuns: 0,
      totalOriginalBytes: 0,
      totalOutputBytes: 0,
      totalBytesSaved: 0,
      avgCompressionRatio: 0,
    };
  }
  return {
    totalRuns: raw.totalRuns || 0,
    compressRuns: raw.compressRuns || 0,
    decompressRuns: raw.decompressRuns || 0,
    totalOriginalBytes: raw.totalOriginalBytes || 0,
    totalOutputBytes: raw.totalOutputBytes || 0,
    totalBytesSaved: raw.totalBytesSaved || 0,
    avgCompressionRatio: Number((raw.avgCompressionRatio || 0).toFixed(2)),
  };
}

function serializeLean(doc) {
  if (!doc) return null;
  return {
    id: String(doc._id),
    operation: doc.operation,
    filename: doc.filename,
    mode_code: doc.mode_code,
    mode_name: doc.mode_name,
    original_size: doc.original_size,
    output_size: doc.output_size,
    compression_ratio: doc.compression_ratio,
    unique_symbols: doc.unique_symbols ?? null,
    crc32: doc.crc32,
    elapsed_ms: doc.elapsed_ms,
    note: doc.note || '',
    created_at: doc.created_at instanceof Date ? doc.created_at.toISOString() : doc.created_at,
    updated_at: doc.updated_at instanceof Date ? doc.updated_at.toISOString() : doc.updated_at,
  };
}

class MongoTransferRepository {
  constructor(model = Transfer) {
    this.model = model;
    this.client = 'mongodb';
  }

  async create(payload) {
    const doc = await this.model.create({
      operation: payload.operation,
      filename: payload.filename,
      filename_lower: payload.filename.toLowerCase(),
      mode_code: payload.mode_code,
      mode_name: payload.mode_name,
      original_size: payload.original_size,
      output_size: payload.output_size,
      compression_ratio: payload.compression_ratio,
      unique_symbols: payload.unique_symbols ?? null,
      crc32: payload.crc32,
      elapsed_ms: payload.elapsed_ms,
      note: payload.note || '',
    });
    return doc.toJSON();
  }

  async list({ q = '', operation, mode, limit = 50, offset = 0 } = {}) {
    const filter = {};
    if (operation) filter.operation = operation;
    if (mode !== undefined) filter.mode_code = mode;
    if (q) {
      const escapedLower = escapeRegex(q.toLowerCase());
      if (/^0x/i.test(q)) {
        const escapedCrc = escapeRegex(q.toUpperCase().replace(/^0X/, '0x'));
        filter.$or = [
          { crc32: { $regex: `^${escapedCrc}` } },
          { filename_lower: { $regex: `^${escapedLower}` } },
        ];
      } else {
        // Anchored lowercase prefix regex uses the { filename_lower: 1 } index
        filter.filename_lower = { $regex: `^${escapedLower}` };
      }
    }

    const [docs, total] = await Promise.all([
      this.model
        .find(filter)
        .sort({ created_at: -1, _id: -1 })
        .skip(offset)
        .limit(limit)
        .lean(),
      this.model.countDocuments(filter),
    ]);

    return {
      items: docs.map(serializeLean),
      total,
      limit,
      offset,
    };
  }

  async findById(id) {
    if (!mongoose.Types.ObjectId.isValid(id)) {
      const err = new Error('Invalid transfer id');
      err.name = 'CastError';
      err.kind = 'ObjectId';
      err.value = id;
      throw err;
    }
    const doc = await this.model.findById(id).lean();
    return serializeLean(doc);
  }

  async updateNote(id, note) {
    if (!mongoose.Types.ObjectId.isValid(id)) {
      const err = new Error('Invalid transfer id');
      err.name = 'CastError';
      err.kind = 'ObjectId';
      err.value = id;
      throw err;
    }
    const doc = await this.model
      .findByIdAndUpdate(
        id,
        { $set: { note } },
        { returnDocument: 'after', runValidators: true }
      )
      .lean();
    return serializeLean(doc);
  }

  async remove(id) {
    if (!mongoose.Types.ObjectId.isValid(id)) {
      const err = new Error('Invalid transfer id');
      err.name = 'CastError';
      err.kind = 'ObjectId';
      err.value = id;
      throw err;
    }
    const doc = await this.model.findByIdAndDelete(id).lean();
    return Boolean(doc);
  }

  async getAnalytics() {
    const [result] = await this.model.aggregate([
      {
        $facet: {
          summary: [
            {
              $group: {
                _id: null,
                totalRuns: { $sum: 1 },
                compressRuns: {
                  $sum: { $cond: [{ $eq: ['$operation', 'compress'] }, 1, 0] },
                },
                decompressRuns: {
                  $sum: { $cond: [{ $eq: ['$operation', 'decompress'] }, 1, 0] },
                },
                totalOriginalBytes: {
                  $sum: { $cond: [{ $eq: ['$operation', 'compress'] }, '$original_size', 0] },
                },
                totalOutputBytes: {
                  $sum: { $cond: [{ $eq: ['$operation', 'compress'] }, '$output_size', 0] },
                },
                totalBytesSaved: {
                  $sum: {
                    $cond: [
                      {
                        $and: [
                          { $eq: ['$operation', 'compress'] },
                          { $gt: ['$original_size', '$output_size'] },
                        ],
                      },
                      { $subtract: ['$original_size', '$output_size'] },
                      0,
                    ],
                  },
                },
                avgCompressionRatio: { $avg: '$compression_ratio' },
              },
            },
          ],
          byMode: [
            {
              $group: {
                _id: { mode_code: '$mode_code', mode_name: '$mode_name' },
                count: { $sum: 1 },
                avgRatio: { $avg: '$compression_ratio' },
              },
            },
            { $sort: { '_id.mode_code': 1 } },
            {
              $project: {
                _id: 0,
                mode_code: '$_id.mode_code',
                mode_name: '$_id.mode_name',
                count: 1,
                avgRatio: { $round: ['$avgRatio', 2] },
              },
            },
          ],
          recent: [
            { $sort: { created_at: -1, _id: -1 } },
            { $limit: 12 },
          ],
        },
      },
    ]);

    const summary = normalizeSummary(result?.summary?.[0]);
    const byMode = result?.byMode || [];
    // Reverse newest-12 so chart renders chronologically left -> right
    const recent = (result?.recent || []).map(serializeLean).reverse();

    return { summary, byMode, recent };
  }

  async ping() {
    if (mongoose.connection.readyState !== 1 || !mongoose.connection.db) {
      return false;
    }
    await mongoose.connection.db.admin().ping();
    return true;
  }
}

module.exports = { MongoTransferRepository };
