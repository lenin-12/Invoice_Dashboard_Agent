const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { openStore } = require('../src/store');
const { loadConfig, validateTables } = require('../src/master-data');
const { processInvoice } = require('../src/pipeline');
const { evaluate } = require('../src/rules');

const project = path.join(__dirname, '..');
const config = loadConfig(path.join(project, 'config', 'data-sources.json'));
const reference = validateTables(config);
const sample = require('../samples/manifest.json').find((s) => s.file === '01_northwind_clean.pdf');
const file = { name: sample.file, buffer: fs.readFileSync(path.join(project, 'samples', sample.file)), mimetype: 'application/pdf' };

(async () => {
  const store = openStore(':memory:');
  store.replaceMasterData(reference);
  assert.strictEqual(store.vendors.length, 50);
  assert.strictEqual(store.purchaseOrders.length, 100);
  assert.strictEqual(store.list().length, 0, 'reference import creates no invoice runs/history');
  assert.deepStrictEqual(store.context().consumed, {}, 'reference import consumes no PO balance');
  assert.strictEqual(store.dataSource(), 'configured');

  const initialBalances = new Map(store.purchaseOrders.map((po) => [po.po, po.amount]));
  // Read and process the real invoice PDF through the normal offline extraction and rules pipeline.
  const run = await processInvoice({ file, store, paceMs: 0 });
  assert.strictEqual(run.decision.status, 'approved', `new valid invoice should approve: ${run.decision.reasons.join(' | ')}`);
  assert.strictEqual(run.extracted.invoice_number, sample.truth.invoice_number);
  assert.strictEqual(run.matched.vendor_id, 'V001');
  assert.strictEqual(run.matched.po, 'PO-4501');
  assert.strictEqual(store.list().length, 1, 'one uploaded invoice creates one run');
  assert.strictEqual(store.context().history.length, 1, 'one run creates one history entry');
  assert.strictEqual(store.context().consumed['PO-4501'], run.extracted.total);
  for (const po of store.purchaseOrders) {
    const expected = initialBalances.get(po.po) - (po.po === 'PO-4501' ? run.extracted.total : 0);
    assert.strictEqual(po.amount - (store.context().consumed[po.po] || 0), expected, `${po.po} balance changed unexpectedly`);
  }

  const savedRun = store.get(run.id);
  const balanceAfterUpload = store.context().consumed['PO-4501'];
  store.replaceMasterData(validateTables(config));
  assert.strictEqual(store.vendors.length, 50);
  assert.strictEqual(store.purchaseOrders.length, 100);
  assert.strictEqual(store.list().length, 1, 're-import preserves invoice history');
  assert.strictEqual(store.get(run.id).decision_status, 'approved');
  assert.strictEqual(store.get(run.id).source_name, file.name);
  assert.strictEqual(store.context().consumed['PO-4501'], balanceAfterUpload, 're-import does not alter committed PO consumption');
  assert.strictEqual(store.get(run.id).decision_status, savedRun.decision_status);
  store.close();

  const mismatchStore = openStore(':memory:');
  mismatchStore.replaceMasterData(reference);
  const mismatched = evaluate({ ...sample.truth, invoice_number: 'NEW-MISMATCH-001', po_reference: 'PO-4502' }, mismatchStore.context());
  assert.strictEqual(mismatched.decision.status, 'needs_review');
  assert.ok(mismatched.checks.some((c) => c.id === 'po' && c.outcome === 'review' && /belongs to a different vendor/.test(c.detail)));
  assert.deepStrictEqual(mismatchStore.context().consumed, {}, 'a cross-vendor PO mismatch cannot change balances');
  mismatchStore.close();

  // Configured reference rows and bundles are distinct; tour work has its own memory store in server.js.
  const tourStore = openStore(':memory:');
  assert.notStrictEqual(tourStore.vendors.length, reference.vendors.length, 'tour store must remain on the isolated bundled demo references');
  tourStore.close();
  const serverSource = fs.readFileSync(path.join(project, 'src', 'server.js'), 'utf8');
  assert.ok(/function newSandbox\(id\)[\s\S]*?openStore\(':memory:'\)/.test(serverSource), 'tour jobs use an in-memory store');
  console.log('PASS  supplied CSVs import 50 vendors/100 POs without runs or consumption; one real new invoice PDF creates one approved run and changes only its matched PO; re-import preserves history/balance; cross-vendor PO is reviewed; tour uses an isolated store');
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
