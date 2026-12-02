const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { evaluate } = require('../src/rules');
const { manualApprovalEligibility } = require('../src/approval-eligibility');
const { openStore } = require('../src/store');

const root = path.join(__dirname, '..');
const clean = require('../samples/manifest.json').find((sample) => sample.file === '01_northwind_clean.pdf').truth;
const fresh = () => openStore(':memory:');
const ctx = fresh().context();

const missingCurrency = evaluate({ ...clean, currency: null }, ctx);
const currencyPolicy = manualApprovalEligibility(missingCurrency.checks);
assert.strictEqual(currencyPolicy.eligible, false);
assert.ok(currencyPolicy.blockers.some((item) => item.id === 'currency' && /currency evidence/i.test(item.resolution)));
assert.ok(currencyPolicy.blockers.some((item) => item.id === 'amount' && /currency evidence/i.test(item.resolution)));

const mismatch = evaluate({ ...clean, currency: 'EUR' }, ctx);
assert.strictEqual(manualApprovalEligibility(mismatch.checks).eligible, false, 'currency mismatch cannot be cleared by a reviewer note');

const overage = evaluate({ ...clean, total: 13000 }, ctx);
const overagePolicy = manualApprovalEligibility(overage.checks);
assert.strictEqual(overagePolicy.requires_recheck, true);
assert.ok(overagePolicy.blockers.some((item) => item.id === 'amount' && /amend the PO|authorize the overage/i.test(item.resolution)));

const closedContext = fresh().context();
closedContext.purchaseOrders = closedContext.purchaseOrders.map((po) => po.po === clean.po_reference ? { ...po, status: 'closed' } : po);
const closed = evaluate(clean, closedContext);
assert.strictEqual(manualApprovalEligibility(closed.checks).requires_recheck, true);

const mismatchContext = fresh().context();
const wrongOwnerPO = mismatchContext.purchaseOrders.find((po) => po.po === clean.po_reference);
wrongOwnerPO.vendor_id = 'V002';
const ownership = evaluate(clean, mismatchContext);
assert.ok(manualApprovalEligibility(ownership.checks).blockers.some((item) => item.id === 'po'));

const bankCheck = { id: 'bank_notice', label: 'Bank change notice', outcome: 'review', detail: 'Changed bank details need a trusted-contact verification.' };
assert.strictEqual(manualApprovalEligibility([bankCheck]).eligible, false);
const confirmed = { outcome: 'confirmed', contact_source: 'vendor_master', method: 'phone_call_to_verified_number_on_file', note: 'Verified beneficiary with vendor master contact.' };
assert.strictEqual(manualApprovalEligibility([bankCheck], { verification: confirmed }).eligible, true);
assert.strictEqual(manualApprovalEligibility([bankCheck], { verification: { ...confirmed, note: 'approved' } }).eligible, false);

const possibleDuplicate = { id: 'duplicate', label: 'Not a duplicate', outcome: 'review', detail: 'Possible re-billing.' };
assert.strictEqual(manualApprovalEligibility([possibleDuplicate]).eligible, false);
assert.strictEqual(manualApprovalEligibility([possibleDuplicate], { duplicate_review: { outcome: 'distinct_invoice', reference: 'Different service month and line items.' } }).eligible, true);
const approvedDuplicate = { id: 'duplicate', label: 'Already processed', outcome: 'reject', detail: 'Already approved in case run_12345678.' };
assert.strictEqual(manualApprovalEligibility([approvedDuplicate], { duplicate_review: { outcome: 'distinct_invoice', reference: 'Different invoice.' } }).eligible, false);

const revisionCheck = { id: 'revision', label: 'Corrected invoice revision', outcome: 'review', detail: 'Material fields changed.' };
assert.strictEqual(manualApprovalEligibility([revisionCheck], { document_comparison: { outcome: 'compared', reference: 'PO and amount compared to the signed invoice.' } }).eligible, true);

// A genuine sample run confirms that note-only settlement cannot bypass missing currency.
const file = { name: 'sample-missing-currency.pdf', buffer: fs.readFileSync(path.join(root, 'samples', '01_northwind_clean.pdf')), mimetype: 'application/pdf' };
const invoiceWithoutCurrency = { ...clean, invoice_number: 'V-CURRENCY-POLICY-1', currency: null };
const store = fresh();
store.save({
  id: 'run_curpol01', created_at: new Date().toISOString(), source_name: file.name,
  extracted: invoiceWithoutCurrency,
  matched: { vendor_id: 'V001', po: clean.po_reference }, checks: missingCurrency.checks,
  decision: missingCurrency.decision, trace: [], duration_ms: 1,
  source: { kind: 'text', text: 'Northwind Industrial Supply\nInvoice No: V-CURRENCY-POLICY-1\nPO Number: PO-4501\nTotal Due: 12,420.00' },
});
assert.throws(() => store.override('run_curpol01', 'approved', 'USD looks likely'), /currency evidence|currency/i);
assert.strictEqual(store.get('run_curpol01').decision_status, 'needs_info');
assert.strictEqual(store.context().consumed['PO-4501'] || 0, 0);
store.close();

console.log('PASS  manual eligibility separates evidence-resolvable warnings from corrected-data/recheck blockers across sample invoice findings');
