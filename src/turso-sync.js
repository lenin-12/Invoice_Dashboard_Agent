const path = require('node:path');
const { Worker } = require('node:worker_threads');

const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

function restore(value) {
  if (Array.isArray(value)) return value.map(restore);
  if (!value || typeof value !== 'object') return value;
  if (typeof value.__invoicedesk_blob === 'string') return Buffer.from(value.__invoicedesk_blob, 'base64');
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, restore(item)]));
}

// The existing store intentionally uses SQLite's synchronous API. This adapter preserves
// that API while a worker uses Turso's official async libSQL client and retains transaction
// boundaries. Remote calls are synchronous to existing callers, so each network round trip
// pauses the calling thread until the worker returns.
class TursoSyncDatabase {
  constructor(url, authToken) {
    this.worker = new Worker(path.join(__dirname, 'turso-worker.js'), { workerData: { url, authToken } });
    this.closed = false;
    this.isTurso = true;
    this.sab = new SharedArrayBuffer(MAX_RESPONSE_BYTES);
    this.worker.on('error', (error) => { this.workerError = error; });
    try { this.request({ op: 'init' }); }
    catch (error) { this.closed = true; this.worker.terminate(); throw error; }
  }

  request(request) {
    if (this.closed) throw new Error('Turso database client is closed.');
    if (this.workerError) throw new Error(`Turso worker failed: ${this.workerError.message}`);
    const sab = this.sab;
    Atomics.store(new Int32Array(sab, 0, 1), 0, 0);
    this.worker.postMessage({ request, sab });
    const state = new Int32Array(sab, 0, 1);
    const wait = Atomics.wait(state, 0, 0, 60_000);
    if (wait === 'timed-out') {
      this.closed = true;
      this.worker.terminate();
      throw new Error('Turso request timed out after 60 seconds; the database client was closed.');
    }
    const length = new DataView(sab).getUint32(4, true);
    const result = JSON.parse(Buffer.from(sab, 8, length).toString('utf8'));
    if (!result.ok) {
      const error = new Error(result.error || 'Turso request failed.');
      if (result.code) error.code = result.code;
      throw error;
    }
    return restore(result.value);
  }

  exec(sql) { return this.request({ op: 'exec', sql }); }
  batch(statements) { return this.request({ op: 'batch', statements }); }

  prepare(sql) {
    return {
      run: (...args) => this.request({ op: 'query', method: 'run', sql, args: args.length === 1 && args[0] && !Array.isArray(args[0]) && typeof args[0] === 'object' && !Buffer.isBuffer(args[0]) ? args[0] : args }),
      get: (...args) => this.request({ op: 'query', method: 'get', sql, args: args.length === 1 && args[0] && !Array.isArray(args[0]) && typeof args[0] === 'object' && !Buffer.isBuffer(args[0]) ? args[0] : args }),
      all: (...args) => this.request({ op: 'query', method: 'all', sql, args: args.length === 1 && args[0] && !Array.isArray(args[0]) && typeof args[0] === 'object' && !Buffer.isBuffer(args[0]) ? args[0] : args }),
    };
  }

  close() {
    if (this.closed) return;
    try { this.request({ op: 'close' }); } finally { this.closed = true; this.worker.terminate(); }
  }
}

module.exports = { TursoSyncDatabase };
