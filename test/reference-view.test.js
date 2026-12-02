const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');
const { processInvoice } = require('../src/pipeline');

const project = path.join(__dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'invoicedesk-reference-view-'));
const dbPath = path.join(temp, 'reference.sqlite');
function request(handle, method, url) {
  const req = Readable.from([]);
  Object.assign(req, { method, url, headers: {}, socket: { remoteAddress: '127.0.0.1' } });
  const res = { writeHead(status, headers) { this.statusCode = status; this.headers = headers; }, end(body) { this.body = Buffer.isBuffer(body) ? body.toString() : String(body || ''); } };
  return Promise.resolve(handle(req, res)).then(() => ({ status: res.statusCode, body: res.body, headers: res.headers }));
}

(async () => {
  process.env.DB_FILE = dbPath;
  process.env.DATA_SOURCES_CONFIG = path.join(project, 'config', 'data-sources.json');
  process.env.OPENAI_API_KEY = '';
  process.env.EXTRACTOR = 'offline';
  const { handle, store } = require('../src/server');

  const home = await request(handle, 'GET', '/');
  assert.strictEqual(home.status, 200);
  assert.match(home.headers['content-type'], /text\/html/);
  assert.strictEqual(home.body, fs.readFileSync(path.join(project, 'public', 'index.html'), 'utf8'), 'server serves the edited public/index.html');
  assert.ok(home.body.includes('InvoiceDesk checks uploaded invoices against these vendors and purchase orders.'));
  assert.ok(!home.body.includes('Vendor approval'), 'the Reference vendors table must not show approval state');
  assert.ok(home.body.includes('<th>Bank digits</th>'));
  assert.ok(home.body.includes('Registered vendors'));
  assert.ok(home.body.includes('Remaining balance'));

  const initial = await request(handle, 'GET', '/api/config');
  const config = JSON.parse(initial.body);
  assert.strictEqual(config.vendors.length, 50);
  assert.strictEqual(config.purchase_orders.length, 100);
  assert.strictEqual(config.data_source, 'configured');
  assert.strictEqual(store.list().length, 0, 'opening Reference/config creates no invoice runs or History entries');
  assert.deepStrictEqual(store.context().consumed, {}, 'reference import consumes no PO balance');
  const po4505 = config.purchase_orders.find((p) => p.po === 'PO-4505');
  const po4601 = config.purchase_orders.find((p) => p.po === 'PO-4601');
  assert.deepStrictEqual({ po: po4505.po, vendor_id: po4505.vendor_id, vendor_name: po4505.vendor_name, status: po4505.status, authorized: po4505.amount, remaining: po4505.remaining }, { po: 'PO-4505', vendor_id: 'V001', vendor_name: 'Northwind Industrial Supply Inc.', status: 'open', authorized: 6200, remaining: 6200 });
  assert.deepStrictEqual({ po: po4601.po, vendor_id: po4601.vendor_id, vendor_name: po4601.vendor_name, status: po4601.status, authorized: po4601.amount, remaining: po4601.remaining }, { po: 'PO-4601', vendor_id: 'V002', vendor_name: 'Bluepeak Cloud Services LLC', status: 'closed', authorized: 18000, remaining: 18000 });

  // One real sample invoice creates a History row; the config balance must use the same approved-total consumption.
  const sample = require('../samples/manifest.json').find((s) => s.file === '02_bluepeak_instalment1.pdf');
  const file = { name: sample.file, mimetype: 'application/pdf', buffer: fs.readFileSync(path.join(project, 'samples', sample.file)) };
  const run = await processInvoice({ file, store, paceMs: 0 });
  assert.strictEqual(run.decision.status, 'approved');
  assert.strictEqual(store.list().length, 1);
  const after = JSON.parse((await request(handle, 'GET', '/api/config')).body);
  const po4502 = after.purchase_orders.find((p) => p.po === 'PO-4502');
  const approvedInHistory = store.list(200).filter((row) => row.po === 'PO-4502' && row.decision === 'approved').reduce((sum, row) => sum + row.total, 0);
  assert.strictEqual(po4502.remaining, po4502.amount - approvedInHistory);
  assert.strictEqual(po4502.remaining, 75000);
  assert.strictEqual(after.purchase_orders.find((p) => p.po === 'PO-4601').remaining, 18000, 'closed status does not hide or change an unbilled balance');
  assert.strictEqual(store.context().consumed['PO-4601'] || 0, 0);
  store.close();
  fs.rmSync(temp, { recursive: true, force: true });
  console.log('PASS  served Reference markup and config API expose 50/100 configured references; PO ownership/status/balances match history; loading config creates no run; PO-4601 remains Closed with its independent balance');
})().catch((e) => { try { fs.rmSync(temp, { recursive: true, force: true }); } catch {} console.error('FAIL', e); process.exit(1); });
