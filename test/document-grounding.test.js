const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');
const { processInvoice } = require('../src/pipeline');

const project = path.join(__dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'invoicedesk-grounding-'));
const oldEnv = Object.fromEntries(['DB_FILE', 'ADMIN_KEY', 'DATA_SOURCES_CONFIG', 'EXTRACTOR', 'OPENAI_API_KEY'].map((k) => [k, process.env[k]]));
process.env.DB_FILE = path.join(temp, 'test.sqlite');
process.env.ADMIN_KEY = `grounding-${crypto.randomBytes(6).toString('hex')}`;
process.env.DATA_SOURCES_CONFIG = path.join(project, 'config', 'data-sources.json');
process.env.EXTRACTOR = 'offline';
process.env.OPENAI_API_KEY = '';

function pdf(lines) {
  const esc = (s) => String(s).replace(/([\\()])/g, '\\$1');
  const body = lines.map((line, i) => `BT /F1 12 Tf 50 ${750 - i * 28} Td (${esc(line)}) Tj ET`).join('\n');
  const stream = Buffer.from(body);
  const objects = [null,
    Buffer.from('<< /Type /Catalog /Pages 2 0 R >>'),
    Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>'),
    Buffer.from('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>'),
    Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'),
    Buffer.concat([Buffer.from(`<< /Length ${stream.length} >>\nstream\n`), stream, Buffer.from('\nendstream')])];
  const chunks = [Buffer.from('%PDF-1.4\n')], offsets = [0]; let pos = chunks[0].length;
  for (let i = 1; i < objects.length; i++) { offsets[i] = pos; const b = Buffer.concat([Buffer.from(`${i} 0 obj\n`), objects[i], Buffer.from('\nendobj\n')]); chunks.push(b); pos += b.length; }
  const xref = pos;
  chunks.push(Buffer.from(`xref\n0 ${objects.length}\n0000000000 65535 f \n${offsets.slice(1).map((v) => `${String(v).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`));
  return Buffer.concat(chunks);
}

function call(handle, url, body, key) {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]);
  Object.assign(req, { method: 'POST', url, headers: { 'content-type': 'application/json', 'x-admin-key': key }, socket: { remoteAddress: '127.0.0.1' } });
  const res = { writeHead(status, headers) { this.statusCode = status; this.headers = headers; }, end(text) { this.body = String(text || ''); } };
  return Promise.resolve(handle(req, res)).then(() => ({ status: res.statusCode, body: JSON.parse(res.body || '{}') }));
}

const tableFile = { name: 'synthetic-hall-ticket-table.pdf', mimetype: 'application/pdf', buffer: pdf([
  'Student Examination Hall Tickets', 'Application No | Hall Ticket No',
  'APP-2026-00417 | HT-991-730', 'APP-2026-00418 | HT-991-731', 'APP-2026-00419 | HT-991-732',
]) };
const plausibleValues = {
  vendor_name: 'Northwind Industrial Supply Inc.', invoice_number: 'APP-2026-00417', invoice_date: '2026-12-02',
  currency: 'USD', subtotal: 1200, tax: 0, total: 1200, po_reference: 'PO-4501',
  description: 'industrial supplies', confidence: 0.99, _engine: 'controlled-test',
};

(async () => {
  const key = process.env.ADMIN_KEY;
  const { handle, store } = require('../src/server');
  const noData = await processInvoice({ file: tableFile, store, paceMs: 0, extractor: async () => ({ confidence: 0.99, _engine: 'controlled-test' }) });
  assert.strictEqual(noData.decision.status, 'needs_info', 'a hall-ticket table with no invoice fields must request an invoice');
  assert.strictEqual(store.get(noData.id).decision_status, 'needs_info');
  assert.ok(noData.checks.some((c) => c.id === 'billing_evidence' && c.outcome === 'info_needed'));
  assert.ok(!noData.checks.some((c) => c.id === 'zero_total'), 'unknown total is not zero');
  assert.strictEqual(store.context().consumed['PO-4501'] || 0, 0);

  const supplied = await processInvoice({ file: tableFile, store, paceMs: 0, extractor: async () => ({ ...plausibleValues }) });
  assert.strictEqual(supplied.decision.status, 'needs_info', 'plausible but unsupported structured/manual values cannot approve');
  assert.strictEqual(supplied.extracted.vendor_name, null);
  assert.strictEqual(supplied.extracted.invoice_number, null);
  assert.strictEqual(supplied.extracted.invoice_date, null);
  assert.strictEqual(supplied.extracted.total, null);
  assert.strictEqual(supplied.extracted.currency, null);
  assert.strictEqual(supplied.extracted.po_reference, null);
  assert.strictEqual(store.get(supplied.id).decision_status, 'needs_info');
  assert.strictEqual(store.context().consumed['PO-4501'] || 0, 0);
  const refusal = await call(handle, `/api/runs/${supplied.id}/override`, { status: 'approved', note: 'Plausible details supplied by reviewer' }, key);
  assert.strictEqual(refusal.status, 400, 'API must refuse an approval when document billing evidence is missing');
  assert.match(refusal.body.error, /does not support|unavailable|could not be resolved/i);
  assert.strictEqual(store.get(supplied.id).decision_status, 'needs_info');
  assert.strictEqual(store.get(supplied.id).settlement_audit.at(-1).outcome, 'blocked');
  assert.strictEqual(store.context().consumed['PO-4501'] || 0, 0);

  const sample = require('../samples/manifest.json').find((s) => s.file === '01_northwind_clean.pdf');
  const genuine = await processInvoice({
    file: { name: sample.file, mimetype: 'application/pdf', buffer: fs.readFileSync(path.join(project, 'samples', sample.file)) },
    store, paceMs: 0, extractor: async () => ({ ...sample.truth, _engine: 'controlled-test' }),
  });
  assert.strictEqual(genuine.decision.status, 'approved', `a genuine invoice with document evidence must follow normal rules: ${genuine.decision.reasons.join(' | ')}`);
  assert.strictEqual(genuine.checks.find((c) => c.id === 'billing_evidence').outcome, 'ok');
  assert.strictEqual(store.context().consumed['PO-4501'], 12420);

  const afterApproval = await processInvoice({ file: tableFile, store, paceMs: 0, extractor: async () => ({ ...plausibleValues }) });
  assert.strictEqual(afterApproval.id === genuine.id, false);
  assert.strictEqual(afterApproval.decision.status, 'needs_info');
  assert.strictEqual(store.get(afterApproval.id).decision_status, 'needs_info', 'the new upload result must be read from its own run, not a preceding approval');
  assert.strictEqual(store.get(afterApproval.id).source_name, tableFile.name);
  assert.strictEqual(store.context().consumed['PO-4501'], 12420, 'a later unsupported upload must not change the earlier approved balance effect');

  const html = fs.readFileSync(path.join(project, 'public', 'index.html'), 'utf8');
  assert.ok(/billingEvidenceBlock[\s\S]*approvalBlocked/.test(html), 'the UI disables Approve from the evidence check');
  assert.ok(/function clearTourForUpload\(filename\)[\s\S]*processEpoch \+= 1;[\s\S]*\$\('#result'\)\.innerHTML = ''/.test(html), 'upload starts with a cleared Process result and a new event epoch');
  assert.ok(/const runId = await stream\(job, epoch\);[\s\S]*if \(epoch !== processEpoch\) return null/.test(html), 'late responses from the previous run are ignored');
  store.close();
  console.log('PASS  hall-ticket table alone and with unsupported plausible values stays needs_info; API approval is blocked and audited; values remain unknown and PO balance is unchanged; evidence-backed invoice approves; a later hall-ticket upload returns its own hold without replacing the prior result or balance');
})().catch((e) => { console.error('FAIL', e); process.exitCode = 1; }).finally(() => {
  for (const [k, v] of Object.entries(oldEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { fs.rmSync(temp, { recursive: true, force: true }); } catch {}
});
