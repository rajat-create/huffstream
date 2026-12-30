'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { openSqlite, closeSqlite } = require('../../src/db/sqlite');
const { createDatabaseAdapter, SqliteTransferRepository } = require('../../src/repositories');
const { WorkerPool } = require('../../src/engine/workerPool');
const { createApp } = require('../../src/app');

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function makeSeededRandom(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function makeSkewedBuffer(length, alphabet, seed) {
  const rng = makeSeededRandom(seed);
  const out = Buffer.allocUnsafe(length);
  for (let i = 0; i < length; i++) {
    out[i] = alphabet[Math.floor(rng() * alphabet.length)];
  }
  return out;
}

async function startTestServer({ repository, maxUploadBytes = 20 * 1024 * 1024, strictAuditPersist = false }) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'huff_api_tmp_'));
  const workerPool = new WorkerPool(2);
  const config = {
    tempDir,
    webDir: path.resolve(__dirname, '../../web'),
    maxUploadBytes,
    corsOrigin: '*',
    strictAuditPersist,
  };
  const app = createApp({ config, repository, workerPool, enableRequestLog: false });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    baseUrl,
    tempDir,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      await workerPool.close();
      fs.rmSync(tempDir, { recursive: true, force: true });
    },
  };
}

async function compressAndVerifyMultipart(baseUrl, name, payload, expectedModeCode) {
  const form = new FormData();
  form.append('file', new Blob([payload], { type: 'application/octet-stream' }), name);
  const rComp = await fetch(`${baseUrl}/api/compress`, { method: 'POST', body: form });
  assert.equal(rComp.status, 200, `${name} compress status`);

  const compBuf = Buffer.from(await rComp.arrayBuffer());
  assert.equal(rComp.headers.get('x-huff-mode-code'), String(expectedModeCode));
  assert.equal(Number(rComp.headers.get('content-length')), compBuf.length);
  assert.equal(Number(rComp.headers.get('x-output-size')), compBuf.length);
  assert.equal(rComp.headers.get('x-audit-status'), 'ok');
  const transferId = rComp.headers.get('x-transfer-id');
  assert.ok(transferId, 'Expected X-Transfer-Id header');

  const decForm = new FormData();
  decForm.append('file', new Blob([compBuf], { type: 'application/octet-stream' }), `${name}.huff`);
  const rDec = await fetch(`${baseUrl}/api/decompress`, { method: 'POST', body: decForm });
  assert.equal(rDec.status, 200, `${name} decompress status`);

  const decBuf = Buffer.from(await rDec.arrayBuffer());
  assert.equal(rDec.headers.get('x-crc32'), rComp.headers.get('x-crc32'));
  assert.equal(sha256(decBuf), sha256(payload));
  return { compBuf, transferId };
}

test('API integration suite (SQLite adapter): streaming, limits, concurrency, CRUD, analytics, CORS', async () => {
  const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'huff_api_db_'));
  const db = openSqlite(path.join(dbDir, 'test.db'));
  const repo = new SqliteTransferRepository(db);
  const srv = await startTestServer({ repository: repo, maxUploadBytes: 12 * 1024 * 1024 });

  try {
    // 1. Health & empty analytics defaults
    const h = await fetch(`${srv.baseUrl}/api/health`, {
      headers: { Origin: 'http://example.com' },
    });
    assert.equal(h.status, 200);
    const healthJson = await h.json();
    assert.equal(healthJson.status, 'ok');
    assert.equal(healthJson.engine, 'huffstream-node');
    assert.equal(healthJson.db, 'sqlite');
    const exposed = (h.headers.get('access-control-expose-headers') || '').toLowerCase();
    assert.ok(exposed.includes('x-transfer-id'));
    assert.ok(exposed.includes('x-huff-mode'));

    const emptyAnalytics = await (await fetch(`${srv.baseUrl}/api/analytics`)).json();
    assert.equal(emptyAnalytics.summary.totalRuns, 0);
    assert.deepEqual(emptyAnalytics.recent, []);

    // 2. Web UI served cleanly
    const uiRes = await fetch(`${srv.baseUrl}/`);
    assert.equal(uiRes.status, 200);
    assert.ok((await uiRes.text()).includes('HuffStream'));

    // 3. Raw body compress/decompress + 413 raw body limit enforcement
    const rawPayload = Buffer.from('raw body streaming test '.repeat(500));
    const rawComp = await fetch(`${srv.baseUrl}/api/compress`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': 'raw_sample.txt' },
      body: rawPayload,
    });
    assert.equal(rawComp.status, 200);
    const rawCompBuf = Buffer.from(await rawComp.arrayBuffer());
    const rawDec = await fetch(`${srv.baseUrl}/api/decompress`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': 'raw_sample.txt.huff' },
      body: rawCompBuf,
    });
    assert.equal(rawDec.status, 200);
    assert.equal(sha256(Buffer.from(await rawDec.arrayBuffer())), sha256(rawPayload));

    // Oversized raw body (without Content-Length bypass via chunked stream) -> 413
    const bigRaw = Buffer.alloc(13 * 1024 * 1024, 0x42);
    const rawTooBig = await fetch(`${srv.baseUrl}/api/compress`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: bigRaw,
    });
    assert.equal(rawTooBig.status, 413);

    // Oversized multipart upload -> 413
    const bigForm = new FormData();
    bigForm.append('file', new Blob([bigRaw]), 'too_big.bin');
    const mpTooBig = await fetch(`${srv.baseUrl}/api/compress`, { method: 'POST', body: bigForm });
    assert.equal(mpTooBig.status, 413);

    // 4. 10 concurrent multi-MB multipart uploads + health responsiveness check
    const concIid = makeSkewedBuffer(256 * 1024, Buffer.from('aaabbcd'), 99);
    const jobs = [
      ['conc_0_zero.bin', Buffer.alloc(0), 0],
      ['conc_1_one.bin', Buffer.from('Z'), 0],
      ['conc_2_rle_5mb.bin', Buffer.alloc(5 * 1024 * 1024, 0x55), 2],
      ['conc_3_rand_1mb.bin', crypto.randomBytes(1024 * 1024), 0],
      ['conc_4_text_512k.txt', Buffer.from('Canonical Huffman Streaming Engine\n'.repeat(15000)), 3],
      ['conc_5_rle_2mb.bin', Buffer.alloc(2 * 1024 * 1024, 0x58), 2],
      ['conc_6_iid_256k.bin', concIid, 1],
      ['conc_7_text_1mb.log', Buffer.from('[INFO] Node WorkerPool chunked upload ok\n'.repeat(20000)), 3],
      ['conc_8_rle_4mb.bin', Buffer.alloc(4 * 1024 * 1024, 0x41), 2],
      ['conc_9_text_256k.csv', Buffer.from('id,val,mode\n1,100,huff\n2,200,rle\n3,300,raw\n'.repeat(6000)), 3],
    ];

    const [results, midHealth] = await Promise.all([
      Promise.all(jobs.map(([name, buf, mode]) => compressAndVerifyMultipart(srv.baseUrl, name, buf, mode))),
      fetch(`${srv.baseUrl}/api/health`),
    ]);
    assert.equal(midHealth.status, 200);
    assert.equal(results.length, 10);

    // 5. Corrupt upload rejected cleanly (HTTP 400)
    const badForm = new FormData();
    badForm.append('file', new Blob([Buffer.from('NOTHUFF_CORRUPT')]), 'corrupt.huff');
    const badRes = await fetch(`${srv.baseUrl}/api/decompress`, { method: 'POST', body: badForm });
    assert.equal(badRes.status, 400);

    // 6. Full CRUD + prefix search + q.length > 100 guard + newest-12 chronological analytics
    const firstId = results[0].transferId;
    const listRes = await (await fetch(`${srv.baseUrl}/api/transfers?q=conc_4`)).json();
    assert.ok(listRes.items.length >= 1);
    assert.ok(listRes.items.every((i) => i.filename.toLowerCase().startsWith('conc_4')));

    const tooLongQ = await fetch(`${srv.baseUrl}/api/transfers?q=${'a'.repeat(101)}`);
    assert.equal(tooLongQ.status, 400);

    const patchRes = await fetch(`${srv.baseUrl}/api/transfers/${encodeURIComponent(firstId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: 'verified run' }),
    });
    assert.equal(patchRes.status, 200);
    assert.equal((await patchRes.json()).note, 'verified run');

    const getRes = await fetch(`${srv.baseUrl}/api/transfers/${encodeURIComponent(firstId)}`);
    assert.equal(getRes.status, 200);
    assert.equal((await getRes.json()).note, 'verified run');

    const analytics = await (await fetch(`${srv.baseUrl}/api/analytics`)).json();
    assert.equal(analytics.recent.length, 12);
    for (let i = 1; i < analytics.recent.length; i++) {
      assert.ok(analytics.recent[i - 1].created_at <= analytics.recent[i].created_at);
    }

    const delRes = await fetch(`${srv.baseUrl}/api/transfers/${encodeURIComponent(firstId)}`, {
      method: 'DELETE',
    });
    assert.equal(delRes.status, 200);
    assert.equal((await fetch(`${srv.baseUrl}/api/transfers/${encodeURIComponent(firstId)}`)).status, 404);
    assert.equal((await fetch(`${srv.baseUrl}/api/transfers/not-a-number`)).status, 400);

    // 7. Zero leaked temp files check
    await new Promise((r) => setTimeout(r, 150));
    assert.deepEqual(fs.readdirSync(srv.tempDir), []);
  } finally {
    await srv.close();
    closeSqlite(db);
    fs.rmSync(dbDir, { recursive: true, force: true });
  }
});

test('Audit DB failure honors STRICT_AUDIT_PERSIST=false (resilient) and true (503)', async () => {
  const failingRepo = {
    client: 'mongodb',
    ping: async () => false,
    create: async () => {
      throw new Error('DB temporarily unreachable');
    },
  };

  const payload = Buffer.from('resilient audit test '.repeat(200));

  const resilientSrv = await startTestServer({ repository: failingRepo, strictAuditPersist: false });
  try {
    const res = await fetch(`${resilientSrv.baseUrl}/api/compress`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': 'a.txt' },
      body: payload,
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-audit-status'), 'skipped');
    assert.equal(res.headers.get('x-transfer-id'), null);
    assert.ok((await res.arrayBuffer()).byteLength > 18);
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(fs.readdirSync(resilientSrv.tempDir), []);
  } finally {
    await resilientSrv.close();
  }

  const strictSrv = await startTestServer({ repository: failingRepo, strictAuditPersist: true });
  try {
    const res = await fetch(`${strictSrv.baseUrl}/api/compress`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': 'b.txt' },
      body: payload,
    });
    assert.equal(res.status, 503);
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(fs.readdirSync(strictSrv.tempDir), []);
  } finally {
    await strictSrv.close();
  }
});

test('MongoDB/Mongoose live integration (runs when TEST_MONGO_URI is set)', async (t) => {
  const mongoUri = process.env.TEST_MONGO_URI;
  if (!mongoUri) {
    t.skip('TEST_MONGO_URI not set; skipping live MongoDB integration test');
    return;
  }

  const adapter = await createDatabaseAdapter({ dbClient: 'mongodb', mongoUri });
  const srv = await startTestServer({ repository: adapter.repository });
  try {
    const { transferId } = await compressAndVerifyMultipart(
      srv.baseUrl,
      'mongo_test.txt',
      Buffer.from('Hello MongoDB + Mongoose '.repeat(100)),
      3
    );
    const fetched = await (await fetch(`${srv.baseUrl}/api/transfers/${transferId}`)).json();
    assert.equal(fetched.filename, 'mongo_test.txt');
    assert.equal((await fetch(`${srv.baseUrl}/api/transfers/${transferId}`, { method: 'DELETE' })).status, 200);
  } finally {
    await srv.close();
    await adapter.close();
  }
});
