'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Transfer } = require('../../src/models/transferModel');
const { MongoTransferRepository } = require('../../src/repositories/mongoTransferRepository');

test('Transfer Mongoose schema validates fields, normalizes filename_lower, and formats toJSON', async () => {
  const valid = new Transfer({
    operation: 'compress',
    filename: 'Report_2026.JSON',
    mode_code: 3,
    mode_name: '0x03 (LZ77 + Canonical Huffman)',
    original_size: 10000,
    output_size: 1200,
    compression_ratio: 88.0,
    unique_symbols: 42,
    crc32: '0xCBF43926',
    elapsed_ms: 4.5,
    note: '  quarterly log  ',
  });

  await valid.validate();
  assert.equal(valid.filename_lower, 'report_2026.json');
  assert.equal(valid.note, 'quarterly log');

  const json = valid.toJSON();
  assert.equal(typeof json.id, 'string');
  assert.equal('_id' in json, false);
  assert.equal('filename_lower' in json, false);

  const invalid = new Transfer({
    operation: 'archive', // invalid enum
    filename: 'x.bin',
    mode_code: 9, // invalid enum
    mode_name: 'bad',
    original_size: -5, // invalid min
    output_size: 1,
    compression_ratio: 0,
    crc32: 'NOTHEX', // invalid regex
    elapsed_ms: -1,
    note: 'a'.repeat(501), // exceeds maxlength
  });
  let err = null;
  try {
    await invalid.validate();
  } catch (caught) {
    err = caught;
  }
  assert.ok(err);
  assert.ok(err.errors.operation);
  assert.ok(err.errors.mode_code);
  assert.ok(err.errors.original_size);
  assert.ok(err.errors.crc32);
  assert.ok(err.errors.elapsed_ms);
  assert.ok(err.errors.note);
});

test('MongoTransferRepository handles empty $facet defaults, newest-12 reversal, and CastError', async () => {
  // Empty collection mock
  const emptyModel = {
    aggregate: async () => [{ summary: [], byMode: [], recent: [] }],
  };
  const emptyRepo = new MongoTransferRepository(emptyModel);
  const emptyAnalytics = await emptyRepo.getAnalytics();
  assert.deepEqual(emptyAnalytics.summary, {
    totalRuns: 0,
    compressRuns: 0,
    decompressRuns: 0,
    totalOriginalBytes: 0,
    totalOutputBytes: 0,
    totalBytesSaved: 0,
    avgCompressionRatio: 0,
  });
  assert.deepEqual(emptyAnalytics.byMode, []);
  assert.deepEqual(emptyAnalytics.recent, []);

  // Verify pipeline sorts DESC before LIMIT 12 and reverses result chronologically
  let capturedPipeline = null;
  const mockModel = {
    aggregate: async (pipeline) => {
      capturedPipeline = pipeline;
      return [
        {
          summary: [{ totalRuns: 2, compressRuns: 2, decompressRuns: 0, avgCompressionRatio: 50 }],
          byMode: [{ mode_code: 3, mode_name: '0x03', count: 2, avgRatio: 50 }],
          recent: [
            { _id: 'b', operation: 'compress', filename: 'newer.txt', mode_code: 3, mode_name: '0x03', original_size: 100, output_size: 50, compression_ratio: 50, crc32: '0x00000001', elapsed_ms: 1, created_at: new Date('2026-12-30T12:00:00Z'), updated_at: new Date('2026-12-30T12:00:00Z') },
            { _id: 'a', operation: 'compress', filename: 'older.txt', mode_code: 3, mode_name: '0x03', original_size: 100, output_size: 50, compression_ratio: 50, crc32: '0x00000002', elapsed_ms: 1, created_at: new Date('2026-12-30T11:00:00Z'), updated_at: new Date('2026-12-30T11:00:00Z') },
          ],
        },
      ];
    },
  };
  const repo = new MongoTransferRepository(mockModel);
  const analytics = await repo.getAnalytics();
  assert.deepEqual(capturedPipeline[0].$facet.recent[0], { $sort: { created_at: -1, _id: -1 } });
  assert.deepEqual(capturedPipeline[0].$facet.recent[1], { $limit: 12 });
  assert.equal(analytics.recent[0].filename, 'older.txt');
  assert.equal(analytics.recent[1].filename, 'newer.txt');

  await assert.rejects(() => repo.findById('not-an-object-id'), (err) => err.name === 'CastError');
});
