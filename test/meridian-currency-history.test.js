const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { processInvoice } = require('../src/pipeline');
const { supportFor } = require('../src/document-grounding');
const { Readable } = require('stream');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'invoicedesk-meridian-'));
const dbFile = path.join(tmp, 'isolated.sqlite');
process.env.DB_FILE = dbFile;
process.env.TURSO_DATABASE_URL = '';
process.env.TURSO_AUTH_TOKEN = '';
process.env.ADMIN_KEY = 'meridian-regression-key';
process.env.DATA_SOURCES_CONFIG = path.join(tmp, 'no-sources.json');
process.env.EXTRACTOR = 'offline';
process.env.OPENAI_API_KEY = '';
const { handle, store } = require('../src/server');

function pdf(lines) {
  const escape = (s) => String(s).replace(/([\\()])/g, '\\$1');
  const stream = Buffer.from(lines.map((line, i) => `BT /F1 12 Tf 50 ${750 - i * 28} Td (${escape(line)}) Tj ET`).join('\n'));
  const objects = [null,
    Buffer.from('<< /Type /Catalog /Pages 2 0 R >>'),
    Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>'),
    Buffer.from('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>'),
    Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'),
    Buffer.concat([Buffer.from(`<< /Length ${stream.length} >>\nstream\n`), stream, Buffer.from('\nendstream')])];
  const chunks = [Buffer.from('%PDF-1.4\n')], offsets = [0]; let position = chunks[0].length;
  for (let i = 1; i < objects.length; i++) {
    offsets[i] = position;
    const bytes = Buffer.concat([Buffer.from(`${i} 0 obj\n`), objects[i], Buffer.from('\nendobj\n')]);
    chunks.push(bytes); position += bytes.length;
  }
  const xref = position;
  chunks.push(Buffer.from(`xref\n0 ${objects.length}\n0000000000 65535 f \n${offsets.slice(1).map((v) => `${String(v).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`));
  return Buffer.concat(chunks);
}

function meridianPdf(invoiceNo, total, currencyLine = `Total Due (USD): ${Number(total).toFixed(2)}`, po = 'PO-4503') {
  return { name: `${invoiceNo}.pdf`, mimetype: 'application/pdf', buffer: pdf([
    'Meridian Office Furnishings', `Invoice No: ${invoiceNo}`, 'Invoice Date: 21 November 2026',
    `PO Number: ${po}`, 'Description: Ergonomic office furnishings', `Subtotal: ${Number(total).toFixed(2)}`,
    'Sales tax: 0.00', currencyLine,
  ]) };
}

const fields = (invoiceNo, total, currency = 'USD', po = 'PO-4503') => ({
  vendor_name: 'Meridian Office Furnishings', invoice_number: invoiceNo, invoice_date: '2026-11-21',
  due_date: '2026-12-21', currency, subtotal: total, tax: 0, total, po_reference: po,
  bank_account_last4: '3302', description: 'Ergonomic office furnishings', confidence: 0.98,
  _engine: 'controlled-regression',
});

async function submit(targetStore, file, extracted) {
  return processInvoice({ file, store: targetStore, paceMs: 0, extractor: async () => ({ ...extracted }) });
}

function apiGet(url) {
  const req = Readable.from([]);
  Object.assign(req, { method: 'GET', url, headers: {}, socket: { remoteAddress: '127.0.0.1' } });
  const res = { writeHead(code) { this.statusCode = code; }, end(body) { this.body = String(body || ''); } };
  return Promise.resolve(handle(req, res)).then(() => ({ status: res.statusCode, body: JSON.parse(res.body || 'null') }));
}

function apiPost(url, body) {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]);
  Object.assign(req, { method: 'POST', url, headers: { 'content-type': 'application/json', 'x-admin-key': process.env.ADMIN_KEY }, socket: { remoteAddress: '127.0.0.1' } });
  const res = { writeHead(code) { this.statusCode = code; }, end(text) { this.body = String(text || ''); } };
  return Promise.resolve(handle(req, res)).then(() => ({ status: res.statusCode, body: JSON.parse(res.body || '{}') }));
}

(async () => {
  // Root-cause reproduction: model text may spell out the same currency as a human-readable name.
  // The source labels the exact payable field with USD; this must normalize to one currency code.
  const cleanText = 'Meridian Office Furnishings\nInvoice No: MOI-82641967\nInvoice Date: 21 November 2026\nPO Number: PO-4503\nTotal Due (USD): 649.28';
  const support = supportFor(fields('MOI-82641967', 649.28, 'US Dollars'), cleanText, store.vendors);
  assert.strictEqual(support.currency_mismatch, false, 'equivalent currency wording must not conflict with the printed USD code');
  assert.strictEqual(support.currency_code, 'USD');

  const cleanStore = require('../src/store').openStore(':memory:');
  const cleanFile = meridianPdf('MOI-82641967', 649.28);
  const clean = await submit(cleanStore, cleanFile, fields('MOI-82641967', 649.28, 'US Dollars'));
  assert.strictEqual(clean.extracted.currency, 'USD');
  assert.strictEqual(clean.checks.find((c) => c.id === 'billing_evidence').outcome, 'ok');
  assert.strictEqual(clean.decision.status, 'approved', clean.decision.reasons.join(' | '));
  assert.strictEqual(cleanStore.context().consumed['PO-4503'], 649.28);
  cleanStore.close();

  const closedStore = require('../src/store').openStore(':memory:');
  closedStore.savePO({ po: 'PO-4601', vendor_id: 'V003', amount: 1000, currency: 'USD', status: 'closed', description: 'Test closed Meridian PO' });
  const closedFile = meridianPdf('MOI-82641969', 100, 'Total Due (USD): 100.00', 'PO-4601');
  const closed = await submit(closedStore, closedFile, fields('MOI-82641969', 100, 'USD', 'PO-4601'));
  assert.strictEqual(closed.extracted.currency, 'USD');
  assert.strictEqual(closed.checks.find((c) => c.id === 'billing_evidence').outcome, 'ok');
  assert.strictEqual(closed.decision.status, 'needs_review');
  assert.match(closed.decision.reasons.join(' '), /closed PO PO-4601/i);
  assert.strictEqual(closedStore.context().consumed['PO-4601'] || 0, 0);
  closedStore.close();

  const retryStore = require('../src/store').openStore(':memory:');
  const retryFile = meridianPdf('MOI-RETRY-01', 100);
  const failedRead = await processInvoice({ file: retryFile, store: retryStore, paceMs: 0, extractor: async () => { throw new Error('temporary reader failure'); } });
  assert.strictEqual(failedRead.decision.status, 'needs_review');
  const retried = retryStore.recheck(failedRead.id, { reviewer: 'Authorized AP reviewer', note: 'Retry after reader service recovery.' });
  assert.strictEqual(retried.decision_status, 'needs_review');
  assert.strictEqual(retried.procurement.recheck_ready, true, 'a successful stored-document reread should become eligible for reviewer approval');
  assert.strictEqual(retried.extracted.currency, 'USD');
  assert.match(retried.decision_history[0].decision.reasons.join(' '), /Automatic reading failed/i, 'the first read failure must remain auditable after recheck');
  const retryApproved = retryStore.override(failedRead.id, 'approved', 'Stored invoice re-read and verified.', 'Authorized AP reviewer');
  assert.strictEqual(retryApproved.decision_status, 'approved');
  assert.strictEqual(retryStore.context().consumed['PO-4503'], 100);
  retryStore.close();

  // Continuous ordinary-upload sequence in one isolated database.
  const missingFile = meridianPdf('MOI-82641967', 649.28, 'Total Due: 649.28');
  const missingFields = fields('MOI-82641967', 649.28, null);
  const held = await submit(store, missingFile, missingFields);
  assert.strictEqual(held.decision.status, 'needs_info');
  assert.match(held.decision.reasons.join(' '), /currency.*missing|missing.*currency/i);
  assert.strictEqual(store.context().consumed['PO-4503'] || 0, 0);

  const rejected = store.override(held.id, 'rejected', 'Prior reviewer decision: currency was missing; rejection retained pending correction.', 'AP reviewer');
  assert.strictEqual(rejected.decision_status, 'rejected');
  assert.match(rejected.override.note, /currency was missing/);

  const unchanged = await submit(store, missingFile, missingFields);
  assert.strictEqual(unchanged.decision.status, 'rejected');
  const unchangedReason = unchanged.checks.find((c) => c.id === 'duplicate')?.detail || '';
  assert.match(unchangedReason, /Earlier case reason: Prior reviewer decision/);
  assert.strictEqual(store.get(unchanged.id).actionable, false);
  assert.strictEqual(store.context().consumed['PO-4503'] || 0, 0);

  const correctedFile = meridianPdf('MOI-82641967', 649.28);
  const corrected = await submit(store, correctedFile, fields('MOI-82641967', 649.28, 'US Dollars'));
  assert.strictEqual(corrected.revision_of, held.id, 'ordinary upload should link to the rejected but correctable information hold');
  assert.strictEqual(corrected.decision.status, 'approved', corrected.decision.reasons.join(' | '));
  assert.strictEqual(store.get(held.id).superseded_by, corrected.id);
  assert.strictEqual(store.context().consumed['PO-4503'], 649.28);

  const approvedResend = await submit(store, correctedFile, fields('MOI-82641967', 649.28, 'USD'));
  assert.strictEqual(approvedResend.decision.status, 'rejected');
  const duplicateReason = approvedResend.checks.find((c) => c.id === 'duplicate')?.detail || '';
  assert.match(duplicateReason, /approved version.*No second approval/i);
  assert.strictEqual(store.context().consumed['PO-4503'], 649.28, 'duplicate must not apply a second PO effect');

  const runsResponse = await apiGet('/api/runs');
  const statsResponse = await apiGet('/api/stats');
  assert.strictEqual(runsResponse.status, 200);
  assert.strictEqual(statsResponse.status, 200);
  assert.strictEqual(runsResponse.body.length, 4, 'History API should return every processed submission after refresh');
  assert.strictEqual(statsResponse.body.total_runs, 4);
  assert.strictEqual(statsResponse.body.purchase_orders.find((p) => p.po === 'PO-4503').remaining, 8300.72);
  const byId = new Map(runsResponse.body.map((r) => [r.id, r]));
  assert.strictEqual(byId.get(held.id).decision, 'rejected', 'History uses the final human decision');
  assert.match(byId.get(held.id).reason, /currency was missing/);
  assert.strictEqual(byId.get(corrected.id).revision_of, held.id);
  assert.match(byId.get(corrected.id).reason, /Approved|approved/i);
  assert.match(byId.get(unchanged.id).reason, /Prior reviewer decision/);
  assert.strictEqual(byId.get(approvedResend.id).decision, 'rejected');
  assert.match(byId.get(approvedResend.id).reason, /approved version/i);

  const approvalAttempt = await apiPost(`/api/runs/${held.id}/override`, { status: 'approved', note: 'stale original approval attempt' });
  assert.strictEqual(approvalAttempt.status, 400);
  assert.match(approvalAttempt.body.error, /superseded/i);
  assert.strictEqual(store.context().consumed['PO-4503'], 649.28);

  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.match(html, /<th>Final status<\/th><th>Reason<\/th>/);
  assert.match(html, /moneyWithCurrency\(p\.remaining, p\.currency\)/);
  store.close();
  const reopened = require('../src/store').openStore(dbFile);
  assert.strictEqual(reopened.list(20).length, 4, 'reopening isolated storage retains History rows');
  assert.strictEqual(reopened.context().consumed['PO-4503'], 649.28);
  reopened.close();
  console.log('PASS  Meridian USD evidence, missing-currency hold, closed-PO review, manual rejection/resend/correction/approval/duplicate sequence, one PO effect, and refreshed History API rows/reasons/revision links');
})().catch((error) => { console.error('FAIL', error); process.exitCode = 1; }).finally(() => {
  try { store.close(); } catch { /* already closed */ }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* cleanup only isolated data */ }
});
