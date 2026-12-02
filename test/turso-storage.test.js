const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openStore, describeTursoInitializationError } = require('../src/store');
const { TursoSyncDatabase } = require('../src/turso-sync');
const { processInvoice } = require('../src/pipeline');
const { loadConfig, validateTables } = require('../src/master-data');

(async () => {
const oldUrl = process.env.TURSO_DATABASE_URL;
const oldToken = process.env.TURSO_AUTH_TOKEN;

const permissionError = Object.assign(new Error('SQL write operations are forbidden (current session doesn\u2019t have write permission)'), { code: 'BLOCKED' });
assert.match(describeTursoInitializationError(permissionError).message, /replace TURSO_AUTH_TOKEN with a full-access database token/i);

// An incomplete remote configuration must not silently create/use a local live DB.
process.env.TURSO_DATABASE_URL = 'libsql://incomplete.example';
delete process.env.TURSO_AUTH_TOKEN;
assert.throws(() => openStore(), /set both TURSO_DATABASE_URL and TURSO_AUTH_TOKEN.*No local database was opened/);

// Explicit in-memory stores remain local and isolated even if deployment settings exist.
const isolated = openStore(':memory:');
assert.equal(isolated.list().length, 0);
isolated.close();

// Exercise the same synchronous store-driver contract over libSQL's file transport;
// the actual deployment URL is tested separately when real Turso credentials exist.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'invoicedesk-turso-'));
let db;
try {
  db = new TursoSyncDatabase(`file:${path.join(dir, 'adapter.db')}`, '');
  db.exec('CREATE TABLE adapter_probe (id INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT NOT NULL, evidence BLOB)');
  db.exec('BEGIN IMMEDIATE');
  const inserted = db.prepare('INSERT INTO adapter_probe (label, evidence) VALUES (?, ?)').run('saved', Buffer.from('invoice evidence'));
  assert.equal(inserted.changes, 1);
  const row = db.prepare('SELECT id, label, evidence FROM adapter_probe WHERE id = ?').get(inserted.lastInsertRowid);
  assert.equal(row.label, 'saved');
  assert.deepEqual(row.evidence, Buffer.from('invoice evidence'));
  db.exec('COMMIT');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM adapter_probe').get().n, 1);

  // Exercise the complete store lifecycle through openStore's Turso-selected path,
  // using an isolated libSQL file endpoint rather than touching the active database.
  process.env.TURSO_DATABASE_URL = `file:${path.join(dir, 'invoicedesk.db')}`;
  process.env.TURSO_AUTH_TOKEN = 'isolated-test-token';
  const store = openStore();
  const tables = validateTables(loadConfig(path.join(__dirname, '..', 'config', 'data-sources.json')));
  store.replaceMasterData(tables);
  assert.equal(store.vendors.length, 50);
  assert.equal(store.purchaseOrders.length, 100);
  assert.equal(store.list().length, 0, 'reference import creates no invoice runs');
  assert.deepEqual(store.context().consumed, {});

  const sample = require('../samples/manifest.json').find((item) => item.file === '01_northwind_clean.pdf');
  const fileFor = (relative, name) => ({ name: name || path.basename(relative), buffer: fs.readFileSync(path.join(__dirname, '..', relative)), mimetype: 'application/pdf' });
  const missingFile = fileFor('test/fixtures/01_missing_currency.pdf');
  const correctedFile = fileFor('test/fixtures/02_corrected_USD.pdf');
  const missingFields = { ...sample.truth, currency: null };
  const missing = await processInvoice({ file: missingFile, store, paceMs: 0, extractor: async () => ({ ...missingFields }) });
  assert.equal(missing.decision.status, 'needs_info');
  assert.equal(store.context().consumed['PO-4501'] || 0, 0);

  const corrected = await processInvoice({ file: correctedFile, store, paceMs: 0, extractor: async () => ({ ...sample.truth, currency: 'USD' }) });
  assert.equal(corrected.decision.status, 'approved');
  assert.equal(corrected.revision_of, missing.id);
  assert.equal(store.get(missing.id).superseded_by, corrected.id);
  assert.equal(store.context().consumed['PO-4501'], sample.truth.total);
  assert.ok(store.getFile(missing.id)?.data.length > 1000, 'original held document persists');
  assert.ok(store.getFile(corrected.id)?.data.length > 1000, 'corrected document persists');

  const resend = await processInvoice({ file: correctedFile, store, paceMs: 0, extractor: async () => ({ ...sample.truth, currency: 'USD' }) });
  assert.notEqual(resend.decision.status, 'approved', 'an already approved revision cannot be approved twice');
  assert.equal(store.context().consumed['PO-4501'], sample.truth.total, 'duplicate resend has no second balance effect');

  const held = await processInvoice({ file: { ...missingFile, name: 'turso-bank-review.pdf' }, store, paceMs: 0,
    extractor: async () => ({ ...sample.truth, invoice_number: 'TURSO-REVIEW-001', notes: 'Our bank details have changed. Please use the updated account for this payment.' }) });
  assert.equal(held.decision.status, 'needs_review');
  const rejected = store.override(held.id, 'rejected', 'Verification could not be completed.', 'Test reviewer');
  assert.equal(rejected.decision_status, 'rejected');
  assert.equal(rejected.settlement_audit.at(-1).outcome, 'settled');
  const consumedBeforeRestart = store.context().consumed['PO-4501'];
  store.close();

  let reopened = openStore();
  assert.equal(reopened.list().length, 4);
  assert.equal(reopened.get(corrected.id).decision_status, 'approved');
  assert.equal(reopened.get(corrected.id).revision_of, missing.id);
  assert.equal(reopened.get(missing.id).superseded_by, corrected.id);
  assert.ok(reopened.getFile(corrected.id)?.data.length > 1000);
  assert.equal(reopened.get(held.id).settlement_audit.at(-1).reviewer_label, 'Test reviewer');
  assert.equal(reopened.context().consumed['PO-4501'], consumedBeforeRestart);
  reopened.replaceMasterData(tables);
  assert.equal(reopened.list().length, 4, 're-import preserves invoice history');
  assert.equal(reopened.context().consumed['PO-4501'], consumedBeforeRestart, 're-import preserves approved PO consumption');
  reopened.close();
} finally {
  if (db) db.close();
  fs.rmSync(dir, { recursive: true, force: true });
  if (oldUrl === undefined) delete process.env.TURSO_DATABASE_URL; else process.env.TURSO_DATABASE_URL = oldUrl;
  if (oldToken === undefined) delete process.env.TURSO_AUTH_TOKEN; else process.env.TURSO_AUTH_TOKEN = oldToken;
}

console.log('PASS  partial Turso config fails closed; isolated SQLite stays local; libSQL adapter preserves rows, blobs, and transactions');
})().catch((error) => { console.error(error); process.exitCode = 1; });
