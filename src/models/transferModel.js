'use strict';

const mongoose = require('mongoose');

const CRC32_REGEX = /^0x[0-9A-F]{8}$/;

function transformTransferDoc(_doc, ret) {
  ret.id = String(ret._id);
  delete ret._id;
  delete ret.filename_lower;
  return ret;
}

const transferSchema = new mongoose.Schema(
  {
    operation: {
      type: String,
      required: true,
      enum: ['compress', 'decompress'],
    },
    filename: {
      type: String,
      required: true,
      trim: true,
      maxlength: 255,
    },
    filename_lower: {
      type: String,
      required: true,
      lowercase: true,
      maxlength: 255,
      default: function defaultFilenameLower() {
        return typeof this.filename === 'string' ? this.filename.toLowerCase() : '';
      },
    },
    mode_code: {
      type: Number,
      required: true,
      enum: [0, 1, 2, 3],
    },
    mode_name: {
      type: String,
      required: true,
      trim: true,
      maxlength: 64,
    },
    original_size: {
      type: Number,
      required: true,
      min: 0,
    },
    output_size: {
      type: Number,
      required: true,
      min: 0,
    },
    compression_ratio: {
      type: Number,
      required: true,
    },
    unique_symbols: {
      type: Number,
      default: null,
      min: 0,
      max: 256,
    },
    crc32: {
      type: String,
      required: true,
      set: (v) => (typeof v === 'string' ? v.trim().toUpperCase().replace(/^0X/, '0x') : v),
      match: CRC32_REGEX,
    },
    elapsed_ms: {
      type: Number,
      required: true,
      min: 0,
    },
    note: {
      type: String,
      default: '',
      trim: true,
      maxlength: 500,
    },
  },
  {
    collection: 'transfers',
    versionKey: false,
    timestamps: {
      createdAt: 'created_at',
      updatedAt: 'updated_at',
    },
    toJSON: { transform: transformTransferDoc },
    toObject: { transform: transformTransferDoc },
  }
);

transferSchema.pre('validate', function syncFilenameLower() {
  if (typeof this.filename === 'string') {
    this.filename_lower = this.filename.toLowerCase();
  }
  if (typeof this.crc32 === 'string') {
    this.crc32 = this.crc32.toUpperCase().replace(/^0X/, '0x');
  }
});

transferSchema.index({ created_at: -1 });
transferSchema.index({ operation: 1, created_at: -1 });
transferSchema.index({ mode_code: 1 });
transferSchema.index({ filename_lower: 1 });
transferSchema.index({ crc32: 1 });

const Transfer = mongoose.models.Transfer || mongoose.model('Transfer', transferSchema);

module.exports = { Transfer, transferSchema, CRC32_REGEX };
