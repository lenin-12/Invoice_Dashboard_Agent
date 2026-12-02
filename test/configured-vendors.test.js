const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { openStore } = require('../src/store');
const { loadConfig, validateTables } = require('../src/master-data');
const { processInvoice } = require('../src/pipeline');
const { evaluate } = require('../src/rules');

const project = path.join(__dirname, '..');
const tables = validateTables(loadConfig(path.join(project, 'config', 'data-sources.json')));
function invoicePdf(lines) {
  const esc = (s) => String(s).replace(/([\\()])/g, '\\$1');
  const stream = Buffer.from(lines.map((line, i) => `BT /F1 12 Tf 50 ${750 - i * 28} Td (${esc(line)}) Tj ET`).join('\n'));
  const objects = [null, Buffer.from('<< /Type /Catalog /Pages 2 0 R >>'), Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>'), Buffer.from('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>'), Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'), Buffer.concat([Buffer.from(`<< /Length ${stream.length} >>\nstream\n`), stream, Buffer.from('\nendstream')])];
  const chunks = [Buffer.from('%PDF-1.4\n')], offsets = [0]; let pos = chunks[0].length;
  for (let i = 1; i < objects.length; i++) { offsets[i] = pos; const b = Buffer.concat([Buffer.from(`${i} 0 obj\n`), objects[i], Buffer.from('\nendobj\n')]); chunks.push(b); pos += b.length; }
  const xref = pos;
  chunks.push(Buffer.from(`xref\n0 ${objects.length}\n0000000000 65535 f \n${offsets.slice(1).map((v) => `${String(v).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`));
  return Buffer.concat(chunks);
}
const cleanFile = { name: 'cedarline-valid-invoice.pdf', mimetype: 'application/pdf', buffer: invoicePdf([
  'Cedarline Office Supplies Ltd.', 'Invoice No: CED-INV-2026-001', 'Invoice Date: 30 November 2026',
  'PO Number: PO-4602', 'Description: Office chairs', 'Subtotal: USD 925.93', 'Tax: USD 74.07', 'Total Due (USD): 1,000.00', 'Bank account ending 3168',
]) };
const cedarlineInvoice = {
  vendor_name: 'Cedarline Office Supplies Ltd.', invoice_number: 'CED-INV-2026-001', invoice_date: '2026-11-30', due_date: '2026-12-30',
  currency: 'USD', subtotal: 925.93, tax: 74.07, total: 1000, po_reference: 'PO-4602', bank_account_last4: '3168',
  description: 'Office chairs', line_items: [], confidence: 0.99,
};

(async () => {
  assert.strictEqual(tables.vendors.length, 50);
  assert.ok(tables.vendors.every((v) => v.approved && v.active), 'all registered companies must be active and approved in configured reference data');
  const cedarline = tables.vendors.find((v) => v.id === 'V007');
  const cedarPo = tables.purchase_orders.find((p) => p.po === 'PO-4602');
  assert.strictEqual(cedarline.name, 'Cedarline Office Supplies Ltd.');
  assert.strictEqual(cedarPo.vendor_id, 'V007');

  const store = openStore(':memory:');
  store.replaceMasterData(tables);
  assert.strictEqual(store.list().length, 0, 'importing the corrected company vendor source creates no invoice runs');
  assert.deepStrictEqual(store.context().consumed, {});

  const run = await processInvoice({ file: cleanFile, store, paceMs: 0, extractor: async () => ({ ...cedarlineInvoice }) });
  assert.strictEqual(run.decision.status, 'approved', run.decision.reasons.join(' | '));
  assert.strictEqual(run.matched.vendor_id, 'V007');
  assert.strictEqual(run.matched.po, 'PO-4602');
  for (const id of ['vendor', 'duplicate', 'po', 'amount', 'bank']) assert.ok(run.checks.some((c) => c.id === id && c.outcome === 'ok'), `normal ${id} check should pass`);
  assert.strictEqual(run.extracted.currency, 'USD');
  assert.strictEqual(store.context().consumed['PO-4602'], 1000);

  // Vendor-only re-import syncs by ID, leaving purchase orders and invoice history/effects alone.
  store.importData({ vendors: tables.vendors });
  assert.strictEqual(store.vendors.length, 50);
  assert.strictEqual(store.vendors.find((v) => v.id === 'V007').approved, true);
  assert.strictEqual(store.list().length, 1);
  assert.strictEqual(store.context().consumed['PO-4602'], 1000);
  store.close();

  const unknownStore = openStore(':memory:'); unknownStore.replaceMasterData(tables);
  const unknown = evaluate({ ...cedarlineInvoice, vendor_name: 'Unregistered Vendor LLC', invoice_number: 'UNKNOWN-2026-001' }, unknownStore.context());
  assert.strictEqual(unknown.decision.status, 'rejected');
  assert.ok(unknown.checks.some((c) => c.id === 'vendor' && c.outcome === 'reject'));
  assert.notStrictEqual(unknown.decision.status, 'approved');
  unknownStore.close();

  const wrongPoStore = openStore(':memory:'); wrongPoStore.replaceMasterData(tables);
  const wrongPo = evaluate({ ...cedarlineInvoice, invoice_number: 'CED-WRONG-PO-001', po_reference: 'PO-4502' }, wrongPoStore.context());
  assert.strictEqual(wrongPo.decision.status, 'needs_review');
  assert.ok(wrongPo.checks.some((c) => c.id === 'po' && c.outcome === 'review' && /belongs to a different vendor/.test(c.detail)));
  assert.strictEqual(wrongPoStore.context().consumed['PO-4502'] || 0, 0);
  wrongPoStore.close();
  console.log('PASS  corrected 50-vendor CSV imports without runs; Cedarline (V007) passes normal checks against owned PO-4602; vendor-only sync preserves history/balance; unknown vendor and foreign-owned PO remain blocked');
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
