CREATE TABLE IF NOT EXISTS transfers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  operation TEXT NOT NULL CHECK (operation IN ('compress', 'decompress')),
  filename TEXT NOT NULL,
  filename_lower TEXT NOT NULL,
  mode_code INTEGER NOT NULL CHECK (mode_code IN (0, 1, 2, 3)),
  mode_name TEXT NOT NULL,
  original_size INTEGER NOT NULL CHECK (original_size >= 0),
  output_size INTEGER NOT NULL CHECK (output_size >= 0),
  compression_ratio REAL NOT NULL,
  unique_symbols INTEGER CHECK (unique_symbols IS NULL OR (unique_symbols >= 0 AND unique_symbols <= 256)),
  crc32 TEXT NOT NULL,
  elapsed_ms REAL NOT NULL CHECK (elapsed_ms >= 0),
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_transfers_created_at ON transfers (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_transfers_operation_created ON transfers (operation, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_transfers_mode_code ON transfers (mode_code);
CREATE INDEX IF NOT EXISTS idx_transfers_filename_lower ON transfers (filename_lower);
CREATE INDEX IF NOT EXISTS idx_transfers_crc32 ON transfers (crc32);
