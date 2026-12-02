# HuffStream

**HuffStream** is an O(1)-RAM streaming HTTP compression/decompression server and hardened C++17 engine supporting **Raw Store (`0x00`)**, **Canonical Huffman (`0x01`)**, **RLE Fast-Path (`0x02`)**, and **Bounded-Window LZ77 + Canonical Huffman (`0x03`)**.
https://huffstream.onrender.com/
---

## Architecture

```text
CLIENT LAYER (Browser UI - 2-Section SaaS Dashboard)
   ┌───────────────────────────────────────────────────────────────────┐
   │ • Multipart Stream Upload   • Real-time Telemetry Header Parser   │
   │ • Section 1: Stream Console • Section 2: Analytics & Transfer Log │
   └─────────────────────────────────┬─────────────────────────────────┘
                                     │ Chunked HTTP Stream
                                     ▼
                         SERVER LAYER (cpp-httplib)
   ┌───────────────────────────────────────────────────────────────────┐
   │ • ContentReceiver (Streams network chunks -> disk, O(1) RAM)      │
   │ • ScopedTempFile (UUID naming + RAII auto-cleanup on exception)   │
   │ • ContentProvider (Streams output disk -> network, O(1) RAM)      │
   └─────────────────────────────────┬─────────────────────────────────┘
                                     │
                                     ▼
                     HARDENED ENGINE LAYER (C++17)
   ┌───────────────────────────────────────────────────────────────────┐
   │ 1. Pass 1 (64KB Chunks) -> Freq Table + IEEE CRC32                │
   │ 2. Contiguous Arena + Deterministic Tie-Breaker Heap + Kraft Cap  │
   │ 3. Pre-Calculation Check (Modes 0x00 / 0x01 / 0x02 / 0x03)        │
   │ 4. 64-bit Register BitWriter / BitReader (uint64_t, no strings)   │
   └───────────────────────────────────────────────────────────────────┘
```

---

## Smart Container Format & Modes (`0x00`–`0x03`)

Every compressed `.huff` container starts with an **18-byte little-endian header**:

| Offset | Size | Field | Description |
| --- | --- | --- | --- |
| `0` | 4 B | Magic | `"HUFF"` (`0x48 0x55 0x46 0x46`) |
| `4` | 1 B | Version | `0x01` |
| `5` | 1 B | Mode | `0x00`, `0x01`, `0x02`, or `0x03` |
| `6` | 8 B | `original_size` | Uncompressed payload length (`uint64_t` LE) |
| `14` | 4 B | `crc32` | IEEE 802.3 CRC32 of original bytes (`uint32_t` LE) |

### Compression Modes & Selection Priority

1. **`0x02` — RLE Fast-Path (`Mode::RleFastPath`)**
   - Selected when `unique_symbols == 1` and `19 < original_size`.
   - Stores a single byte (`uint8_t symbol`) after the header; decompressor reconstructs `original_size` bytes in 64KB chunks.
2. **`0x03` — LZ77 + Canonical Huffman (`Mode::Lz77CanonicalHuffman`)**
   - Selected when `unique_symbols >= 2`, `original_size >= 32`, and its exact predicted size is smaller than both `0x01` and `original_size`.
   - Uses a bounded **64KB sliding history window**, 16K-bucket 3-byte hash-chain matcher (`kMaxChain = 32`, match lengths `3..258`, distances `1..65535`), and an RAII-guarded `.lztok` stream to keep RAM O(1).
   - Serializes a 284-byte literal/length codebook (`0..255` literals + `256..283` length buckets) and a 32-byte distance codebook (`0..31`), followed by the bit-packed token stream.
3. **`0x01` — Canonical Huffman (`Mode::CanonicalHuffman`)**
   - Selected when `0x01` is smaller than `original_size` and `0x03` does not beat `0x01` (e.g., skewed i.i.d. distributions without long repeated substrings).
   - Serializes a 256-byte canonical code-length table (1 byte per symbol, max 32-bit codes via Kraft redistribution) followed by the MSB-first 64-bit packed bitstream.
4. **`0x00` — Raw Store (`Mode::RawStore`)**
   - Selected for 0-byte inputs, 1-byte inputs, or incompressible/random data where `Compressed >= Original`.
   - Streams raw bytes directly without inflation.

---

## Project Layout

- `include/huff_engine.hpp`, `src/huff_engine.cpp` — Hardened compression/decompression engine (`0x00`–`0x03`)
- `include/scoped_temp_file.hpp` — UUID v4 RAII temp file lifecycle manager
- `src/server_main.cpp` — `cpp-httplib` streaming HTTP server (`ContentReader` + `ContentProvider`)
- `third_party/httplib.h` — Single-header `cpp-httplib`
- `web/index.html`, `web/styles.css`, `web/app.js` — 2-section SaaS browser UI with real-time telemetry header parser
- `tests/engine_unit_tests.cpp` — C++ unit tests for all 4 modes and boundary inputs
- `tests/torture_test.py` — End-to-end HTTP + 10-concurrent-upload + leak-check verification suite
- `build.ps1` — PowerShell build script (`g++ -std=c++17 -O2`)

---

## Build & Run Instructions

### Prerequisites
- Windows with `g++` (MSYS2 UCRT64 / MinGW-w64, C++17)
- Python 3.x with `requests` (for `tests/torture_test.py`)

### Build

```powershell
powershell -ExecutionPolicy Bypass -File .\build.ps1
```

This produces `huffstream_server.exe` and `engine_unit_tests.exe`.

### Run the Server

```powershell
.\huffstream_server.exe --host 127.0.0.1 --port 8080 --web-dir .\web
```

Open `http://127.0.0.1:8080/` in your browser:
- **Section 1 (Stream Console)**: Upload files via multipart stream, watch real-time `X-Huff-*` response headers at `HEADERS_RECEIVED`, and inspect the reduction donut gauge.
- **Section 2 (Analytics & Transfer Log)**: Scroll down (or click **Scroll down for Analytics & Transfer Log**) to view the live bar chart and searchable transfer audit table.

### HTTP API & Telemetry Headers

- `GET /api/health` — Returns `{"status":"ok","engine":"huffstream-cpp17"}`
- `POST /api/compress` — Multipart or raw stream upload -> returns compressed `.huff` stream
- `POST /api/decompress` — Multipart or raw stream upload -> returns restored stream (verified via CRC32)

Response telemetry headers:
`X-Huff-Mode`, `X-Huff-Mode-Code`, `X-Original-Size`, `X-Compressed-Size`, `X-Output-Size`, `X-Compression-Ratio`, `X-Unique-Symbols`, `X-CRC32`, `X-Elapsed-Ms`.

---

## Verification & Benchmark Notes

Run tests after building:

```powershell
.\engine_unit_tests.exe
python .\tests\torture_test.py
```

Observed results from `tests/torture_test.py` and `engine_unit_tests.exe`:

| Workload | Mode Selected | Original Size | Compressed Size |
| --- | --- | ---: | ---: |
| `zero_byte.bin` | `0x00 (Raw Store)` | 0 B | 18 B |
| `one_byte.bin` | `0x00 (Raw Store)` | 1 B | 19 B |
| `ten_mb_AAA.bin` | `0x02 (RLE Fast-Path)` | 10,485,760 B | 19 B |
| `random_2mb.bin` | `0x00 (Raw Store)` | 2,097,152 B | 2,097,170 B |
| `iid_skewed_512k.bin` | `0x01 (Canonical Huffman)` | 524,288 B | 147,370 B |
| `structured_1mb.json` | `0x03 (LZ77 + Canonical Huffman)` | 1,048,572 B | 6,477 B |
| `conc_4_text_512k.txt` | `0x03 (LZ77 + Canonical Huffman)` | 525,000 B | 3,155 B |
| `conc_7_text_1mb.log` | `0x03 (LZ77 + Canonical Huffman)` | 1,000,000 B | 5,700 B |
| `conc_9_text_256k.csv` | `0x03 (LZ77 + Canonical Huffman)` | 258,000 B | 1,736 B |

All 10 concurrent multi-MB multipart uploads pass SHA-256 round-trip verification with zero leaked temp files in `--temp-dir`.
