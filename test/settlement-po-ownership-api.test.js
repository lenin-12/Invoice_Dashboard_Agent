const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');
const { processInvoice } = require('../src/pipeline');

const project = path.join(__dirname, '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'invoicedesk-po-owner-api-'));
const dbPath = path.join(dir, 'settlement.sqlite');
function pdf(lines) {
  const esc = (s) => String(s).replace(/([\\()])/g, '\\$1');
  const stream = Buffer.from(lines.map((line, i) => `BT /F1 12 Tf 50 ${750 - i * 28} Td (${esc(line)}) Tj ET`).join('\n'));
  const objects = [null, Buffer.from('<< /Type /Catalog /Pages 2 0 R >>'), Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>'), Buffer.from('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>'), Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'), Buffer.concat([Buffer.from(`<< /Length ${stream.length} >>\nstream\n`), stream, Buffer.from('\nendstream')])];
  const chunks = [Buffer.from('%PDF-1.4\n')], offsets = [0]; let pos = chunks[0].length;
  for (let i = 1; i < objects.length; i++) { offsets[i] = pos; const b = Buffer.concat([Buffer.from(`${i} 0 obj\n`), objects[i], Buffer.from('\nendobj\n')]); chunks.push(b); pos += b.length; }
  const xref = pos;
  chunks.push(Buffer.from(`xref\n0 ${objects.length}\n0000000000 65535 f \n${offsets.slice(1).map((v) => `${String(v).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`));
  return Buffer.concat(chunks);
}

function call(handle, url, body, key) {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]);
  Object.assign(req, { method: 'POST', url, headers: { 'content-type': 'application/json', 'x-admin-key': key }, socket: { remoteAddress: '127.0.0.1' } });
  const res = { writeHead(status, headers) { this.statusCode = status; this.headers = headers; }, end(body) { this.body = String(body || ''); } };
  return Promise.resolve(handle(req, res)).then(() => ({ status: res.statusCode, body: JSON.parse(res.body || '{}') }));
}

(async () => {
  const adminKey = `ownership-test-${crypto.randomBytes(6).toString('hex')}`;
  process.env.DB_FILE = dbPath;
  process.env.ADMIN_KEY = adminKey;
  process.env.DATA_SOURCES_CONFIG = path.join(project, 'config', 'data-sources.json');
  process.env.EXTRACTOR = 'offline';
  process.env.OPENAI_API_KEY = '';
  const { handle, store } = require('../src/server');
  const file = { name: 'apex_wrong_vendor_po.pdf', mimetype: 'application/pdf', buffer: pdf([
    'Apex Freight Partners', 'Invoice No: AFP-93521748', 'Invoice Date: 30 November 2026', 'PO Number: PO-4502',
    'Freight services', 'Total Due (USD): 917.43', 'Bank account ending 6592',
  ]) };
  const invoice = {
    vendor_name: 'Apex Freight Partners', invoice_number: 'AFP-93521748', invoice_date: '2026-11-30', due_date: '2026-12-30',
    currency: 'USD', subtotal: 849.47, tax: 67.96, total: 917.43, po_reference: 'PO-4502', bank_account_last4: '6592',
    description: 'Freight services', line_items: [], confidence: 0.99,
  };
  const run = await processInvoice({ file, store, paceMs: 0, extractor: async () => ({ ...invoice }) });
  assert.strictEqual(run.decision.status, 'needs_review');
  assert.strictEqual(store.get(run.id).matched.vendor_id, 'V004');
  assert.strictEqual(store.get(run.id).matched.po, 'PO-4502');
  assert.strictEqual(store.get(run.id).matched.po_vendor_id, 'V002');

  // UI-bypassing API attempt from an authorized AP credential, with a persuasive note, must still be blocked.
  const refused = await call(handle, `/api/runs/${run.id}/override`, { status: 'approved', note: 'Authorized AP reviewer approved after review', reviewer: 'Authorized AP reviewer' }, adminKey);
  assert.strictEqual(refused.status, 400);
  assert.match(refused.body.error, /PO PO-4502 belongs to vendor V002, but the invoice vendor resolved to V004/);
  assert.match(refused.body.error, /Procurement must confirm a PO belonging to this vendor/);
  assert.strictEqual(store.get(run.id).decision_status, 'needs_review');
  assert.strictEqual(store.context().consumed['PO-4502'] || 0, 0);
  const blockedAudit = store.get(run.id).settlement_audit.at(-1);
  assert.deepStrictEqual({ outcome: blockedAudit.outcome, actor_id: blockedAudit.actor_id, actor_type: blockedAudit.actor_type, invoice_number: blockedAudit.invoice_number, vendor_id: blockedAudit.vendor_id, po: blockedAudit.po }, {
    outcome: 'blocked', actor_id: 'shared-admin-key', actor_type: 'shared_credential', invoice_number: 'AFP-93521748', vendor_id: 'V004', po: 'PO-4502',
  });
  assert.match(blockedAudit.reason, /different vendor|belongs to vendor/);

  // Procurement records an exact replacement PO; recheck reruns the normal rules, while source extraction keeps PO-4502.
  const rechecked = await call(handle, `/api/runs/${run.id}/recheck`, { replacement_po: 'PO-4504', note: 'Procurement authorized replacement PO-4504', reviewer: 'Procurement AP' }, adminKey);
  assert.strictEqual(rechecked.status, 200);
  assert.strictEqual(rechecked.body.procurement.recheck_ready, true);
  assert.strictEqual(rechecked.body.extracted.po_reference, 'PO-4502');
  assert.strictEqual(rechecked.body.matched.po, 'PO-4504');
  assert.strictEqual(rechecked.body.matched.vendor_id, 'V004');
  assert.strictEqual(rechecked.body.matched.po_vendor_id, 'V004');

  const approved = await call(handle, `/api/runs/${run.id}/override`, { status: 'approved', note: 'All corrected checks passed', reviewer: 'Authorized AP reviewer' }, adminKey);
  assert.strictEqual(approved.status, 200);
  assert.strictEqual(approved.body.decision_status, 'approved');
  assert.strictEqual(approved.body.override.actor_id, 'shared-admin-key');
  assert.ok(approved.body.override.at, 'successful decision uses a server timestamp');
  assert.strictEqual(store.context().consumed['PO-4502'] || 0, 0);
  assert.strictEqual(store.context().consumed['PO-4504'], 917.43);
  const successAudit = store.get(run.id).settlement_audit.at(-1);
  assert.strictEqual(successAudit.outcome, 'settled');
  assert.strictEqual(successAudit.invoice_number, 'AFP-93521748');
  assert.strictEqual(successAudit.po, 'PO-4504');
  assert.match(successAudit.reason, /checks passed/);

  const retry = await call(handle, `/api/runs/${run.id}/override`, { status: 'approved', note: 'retry', reviewer: 'Authorized AP reviewer' }, adminKey);
  assert.strictEqual(retry.status, 400);
  assert.strictEqual(store.context().consumed['PO-4504'], 917.43);
  assert.strictEqual(store.get(run.id).settlement_audit.at(-1).outcome, 'blocked');

  const ui = fs.readFileSync(path.join(project, 'public', 'index.html'), 'utf8');
  assert.ok(ui.includes('Procurement must confirm a PO belonging to this vendor.'), 'UI provides the same ownership block reason');
  assert.ok(/ownershipBlocked[\s\S]*approvalBlocked/.test(ui), 'ownership eligibility disables approval independent of the headline');
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
  console.log('PASS  approval API blocks cross-vendor PO despite reviewer note; attempt audit records shared actor; authorized same-vendor PO correction rechecks and approves once with one balance effect');
})().catch((e) => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} console.error('FAIL', e); process.exit(1); });
