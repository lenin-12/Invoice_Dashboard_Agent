// Async libSQL client hosted in a worker so the existing synchronous SQLite store
// contract can be preserved while keeping network I/O off the app's main thread.
const { parentPort, workerData } = require('node:worker_threads');
const { createClient } = require('@libsql/client');

const HEADER_BYTES = 8;
let client;
let tx = null;

function serializable(value) {
  if (typeof value === 'bigint') return Number(value);
  if (value instanceof ArrayBuffer) return { __invoicedesk_blob: Buffer.from(value).toString('base64') };
  if (ArrayBuffer.isView(value)) return { __invoicedesk_blob: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64') };
  return value;
}

function writeResponse(sab, payload) {
  const bytes = Buffer.from(JSON.stringify(payload), 'utf8');
  const view = new DataView(sab);
  if (bytes.length > sab.byteLength - HEADER_BYTES) {
    const small = Buffer.from(JSON.stringify({ error: 'Turso response exceeded the local bridge limit.' }));
    view.setUint32(4, small.length, true);
    Buffer.from(sab, HEADER_BYTES).set(small);
  } else {
    view.setUint32(4, bytes.length, true);
    Buffer.from(sab, HEADER_BYTES).set(bytes);
  }
  Atomics.store(new Int32Array(sab, 0, 1), 0, 1);
  Atomics.notify(new Int32Array(sab, 0, 1), 0);
}

async function execute(sql, args) {
  const target = tx || client;
  const rs = await target.execute({ sql, args: args || [] });
  return {
    rows: rs.rows.map((row) => Object.fromEntries(rs.columns.map((name, index) => [name, serializable(row[index])]))),
    changes: rs.rowsAffected || 0,
    lastInsertRowid: rs.lastInsertRowid == null ? 0 : Number(rs.lastInsertRowid),
  };
}

async function run(request) {
  if (request.op === 'init') {
    client = createClient({ url: workerData.url, authToken: workerData.authToken });
    await client.execute('SELECT 1 AS connected');
    return { connected: true };
  }
  if (!client) throw new Error('Turso client is not initialized.');
  if (request.op === 'exec') {
    const sql = String(request.sql || '').trim();
    if (/^BEGIN(?:\s+IMMEDIATE|\s+EXCLUSIVE|\s+DEFERRED)?\s*;?$/i.test(sql)) {
      if (tx) throw new Error('A Turso transaction is already open.');
      tx = await client.transaction('write');
    } else if (/^COMMIT\s*;?$/i.test(sql)) {
      if (!tx) throw new Error('No Turso transaction is open.');
      const current = tx; tx = null; await current.commit();
    } else if (/^ROLLBACK\s*;?$/i.test(sql)) {
      if (tx) { const current = tx; tx = null; await current.rollback(); }
    } else if (tx) await tx.executeMultiple(sql);
    else await client.executeMultiple(sql);
    return { changes: 0, lastInsertRowid: 0 };
  }
  if (request.op === 'query') {
    const result = await execute(request.sql, request.args);
    return request.method === 'all' ? result.rows : request.method === 'get' ? result.rows[0] || null : result;
  }
  if (request.op === 'batch') {
    const stmts = request.statements || [];
    const results = tx ? await tx.batch(stmts) : await client.batch(stmts, 'write');
    return results.map((rs) => ({ changes: rs.rowsAffected || 0, lastInsertRowid: rs.lastInsertRowid == null ? 0 : Number(rs.lastInsertRowid) }));
  }
  if (request.op === 'close') {
    if (tx) { const current = tx; tx = null; await current.rollback(); }
    await client.close(); client = null;
    return { closed: true };
  }
  throw new Error(`Unknown Turso bridge operation: ${request.op}`);
}

let queue = Promise.resolve();
parentPort.on('message', (message) => {
  queue = queue.then(async () => {
    const { request, sab } = message;
    try { writeResponse(sab, { ok: true, value: await run(request) }); }
    catch (error) { writeResponse(sab, { ok: false, error: error?.message || String(error), code: error?.code || null }); }
  }).catch(() => {});
});
