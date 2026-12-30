# HuffStream (Node.js Backend)

**HuffStream** is an O(1)-RAM streaming HTTP compression/decompression REST API built with **Node.js, Express 5, Worker Threads, and MongoDB (Mongoose)** — with a pluggable **SQLite** adapter (`node:sqlite`) for zero-setup offline runs.

It implements a pure Node.js streaming engine that is **100% byte-for-byte compatible** with the original C++17 `.huff` v1 container format (preserved under `legacy-cpp/`) across all 4 modes:
- **`0x00` — Raw Store** (0-byte, 1-byte, single-symbol `<= 19 B`, or incompressible inputs)
- **`0x01` — Canonical Huffman** (skewed i.i.d. data, 32-bit Kraft-capped canonical codebook)
- **`0x02` — RLE Fast-Path** (single-symbol payloads `>= 20 B` compressed to 19 bytes)
- **`0x03` — LZ77 + Canonical Huffman** (64KB sliding window, 16K hash-chain matcher)

---

## Architecture

- **Layered Express Structure:** `routes -> controllers -> services -> repositories -> models/db`
- **Non-Blocking Compression:** Heavy LZ77/Huffman/CRC32 work runs in a bounded `node:worker_threads` pool (`src/engine/workerPool.js`), keeping `/api/health` and concurrent requests responsive.
- **Fast Bit I/O:** `src/engine/bitStream.js` uses two unsigned 32-bit registers (`hi`, `lo`) — `BigInt` is restricted to the Kraft sum (`1n << 32n`) and 8-byte `original_size` header.
- **Race-Free Streaming & Temp Cleanup:** Uses `node:stream/promises` `pipeline()` for both multipart (`busboy`) and raw body uploads (enforcing `MAX_UPLOAD_BYTES` with HTTP `413`), and awaits read-stream `'close'` before unlinking temp files on Windows/POSIX.
- **Dual Database Support (Repository Pattern):**
  - **MongoDB + Mongoose** (`DB_CLIENT=mongodb`, default) with schema validation, enums, indexes (`filename_lower`, `crc32`, `created_at`), and `$facet` aggregation analytics.
  - **SQLite** (`DB_CLIENT=sqlite` via built-in `node:sqlite`) implementing the identical repository interface for zero-setup local runs/tests.
- **CORS-Safe Telemetry:** Explicitly exposes all `X-Huff-*`, `X-Transfer-Id`, `X-Audit-Status`, and `Content-Disposition` headers in `cors()`.

---

## Quick Start

### Prerequisites
- **Node.js `>= 22.13.0`** (uses built-in `node:sqlite` for the offline adapter and `node:test` for tests; Node 24+ runs without experimental warnings).
- **MongoDB** (local `mongod` or MongoDB Atlas) when running with `DB_CLIENT=mongodb`.

### Install & Configure

```bash
npm install
cp .env.example .env
```

Edit `.env`:
- **MongoDB (default):** set `DB_CLIENT=mongodb` and `MONGO_URI=mongodb://127.0.0.1:27017/huffstream`
- **Offline SQLite fallback:** set `DB_CLIENT=sqlite` (stores data in `./data/huffstream.db`)

### Run

```bash
npm start      # Production start
npm run dev    # Auto-reload via node --watch
```

Open `http://127.0.0.1:8080/` in your browser for the dashboard (persisted analytics chart, transfer audit log, prefix search, inline note editing, and delete actions).

---

## REST API Endpoints

| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/api/health` | Engine (`huffstream-node`), active `db` (`mongodb`/`sqlite`), connectivity, worker pool size |
| `POST` | `/api/compress` | Multipart or raw stream upload -> `.huff` stream + `X-Huff-*`, `X-Transfer-Id`, `X-Audit-Status` |
| `POST` | `/api/decompress` | Multipart or raw `.huff` upload -> CRC32-verified restored stream + telemetry headers |
| `GET` | `/api/transfers` | List & filter logs (`?q=`, `?operation=`, `?mode=`, `?limit=`, `?offset=`; prefix search capped at 100 chars) |
| `GET` | `/api/transfers/:id` | Fetch single transfer audit record |
| `PATCH` | `/api/transfers/:id` | Update optional `note` field (max 500 chars) |
| `DELETE` | `/api/transfers/:id` | Delete a transfer record |
| `GET` | `/api/analytics` | Totals, bytes saved, avg ratio, mode breakdown, and newest 12 chronological entries |

### Audit Resilience (`STRICT_AUDIT_PERSIST`)
- `false` *(default)*: if saving the audit log fails after compression completes, the error is logged, `X-Audit-Status: skipped` is returned (`X-Transfer-Id` omitted), and the verified file still downloads cleanly.
- `true`: returns HTTP `503` if the audit insert fails.

---

## Testing

```bash
npm test            # Unit + integration tests (uses SQLite by default)
npm run test:unit   # CRC32, BitStream (hi/lo), HuffEngine, Mongoose schema validation
npm run test:api    # Streaming, 413 limits, 10 concurrent uploads, CRUD, analytics, CORS
npm run test:compat # Compiles legacy-cpp/ with g++ & verifies byte-for-byte Node <-> C++ parity
npm run test:all    # Runs everything above
```

To also run the live MongoDB/Mongoose integration test inside `tests/integration/api.test.js`:

```powershell
$env:TEST_MONGO_URI="mongodb://127.0.0.1:27017/huffstream_test"; npm run test:api
```

---

## Project Layout

- `src/config/env.js` — Environment validation & defaults
- `src/db/` — Mongoose connection (`mongoose.js`) and SQLite adapter (`sqlite.js`, `schema.sql`)
- `src/models/transferModel.js` — Mongoose `Transfer` schema, indexes, validation, `toJSON` transform
- `src/engine/` — Pure Node.js compression engine (`constants`, `crc32`, `bitStream`, `canonicalHuffman`, `lz77`, `huffEngine`) + `worker.js` / `workerPool.js`
- `src/repositories/` — `MongoTransferRepository` (`$facet` analytics) & `SqliteTransferRepository`
- `src/services/` — `CompressionService`, `TransferService`, `AnalyticsService`
- `src/controllers/`, `src/routes/`, `src/middleware/` — Express MVC HTTP layer, `pipeline()` streaming uploads, error mapping
- `web/` — SaaS browser dashboard integrated with persisted REST APIs
- `legacy-cpp/` — Original C++17 engine & tests preserved for reference and cross-engine testing
