const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseXlsx, readTable, validateTables } = require('../src/master-data');
const { openStore } = require('../src/store');
const { evaluate } = require('../src/rules');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'invoicedesk-import-'));
try {
  const vendorXlsx = path.join(__dirname, 'fixtures', 'vendor-master.xlsx');
  const v = parseXlsx(fs.readFileSync(vendorXlsx), 'Vendors');
  assert.strictEqual(v[0].vendor_id, '0007'); assert.strictEqual(v[0].bank_last4, '0012');
  assert.throws(() => parseXlsx(fs.readFileSync(vendorXlsx), 'Missing'), /Worksheet "Missing" was not found/);

  const vendors = path.join(dir, 'vendors.csv'), pos = path.join(dir, 'purchase_orders.csv');
  fs.writeFileSync(vendors, 'vendor_id,name,approval_status,active_status,bank_last4,aliases,payment_terms\n0007,Example Vendor,approved,active,0012,Example,Net 30\n');
  fs.writeFileSync(pos, 'po_number,vendor_id,authorized_amount,currency,status,description\nPO-0001,0007,1000,USD,open,consulting\n');
  const config = { vendors, purchase_orders: pos };
  let data = validateTables(config);
  assert.strictEqual(data.vendors[0].id, '0007'); assert.strictEqual(data.vendors[0].bank_last4, '0012');
  assert.strictEqual(data.purchase_orders[0].vendor_id, '0007');
  const xlsxData = validateTables({ vendors:vendorXlsx, vendor_sheet:'Vendors', purchase_orders:pos });
  assert.strictEqual(xlsxData.vendors[0].id, '0007'); assert.strictEqual(xlsxData.vendors[0].bank_last4, '0012');

  const store = openStore(':memory:');
  store.replaceMasterData(data);
  const invoice = { vendor_name:'Example Vendor', invoice_number:'A-100', invoice_date:'2026-11-01', currency:'USD', total:200, po_reference:'PO-0001', bank_account_last4:'0012', description:'consulting', line_items:[], confidence:.95 };
  const ev = evaluate(invoice, store.context());
  store.save({ id:'run_test0001', created_at:new Date().toISOString(), source_name:'actual-sample.pdf', extracted:invoice, matched:ev.matched, checks:ev.checks, decision:ev.decision, trace:[], duration_ms:1, explanation:'', source:{} });
  assert.strictEqual(store.context().consumed['PO-0001'], 200);
  store.replaceMasterData(validateTables(config));
  assert.strictEqual(store.vendors.length, 1); assert.strictEqual(store.purchaseOrders.length, 1); assert.strictEqual(store.context().consumed['PO-0001'], 200); assert.strictEqual(store.list().length, 1);

  fs.writeFileSync(pos, 'po_number,vendor_id,authorized_amount,currency,status,description\nPO-0001,NO-SUCH-VENDOR,1000,USD,open,consulting\n');
  assert.throws(() => validateTables(config), /purchase_orders\.csv.*row 2, column "vendor_id": unknown vendor ID/);
  assert.strictEqual(store.vendors[0].id, '0007'); assert.strictEqual(store.context().consumed['PO-0001'], 200);

  fs.writeFileSync(pos, 'po_number,vendor_id,authorized_amount,currency,status,description\nPO-0001,0007,1000,USD,closed,consulting\n');
  data = validateTables(config); store.replaceMasterData(data);
  const closed = evaluate({ ...invoice, invoice_number:'A-101' }, store.context());
  assert.strictEqual(closed.decision.status, 'needs_review'); assert.ok(closed.decision.reasons.some((x) => /closed PO PO-0001/.test(x)));
  store.close();
  console.log('PASS  XLSX/CSV import preserves leading zeros; bad references and failed imports do not alter active data; repeat import preserves history and PO consumption; closed PO is routed to review');
} finally { fs.rmSync(dir, { recursive:true, force:true }); }
