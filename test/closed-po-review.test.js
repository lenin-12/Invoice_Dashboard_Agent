const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { openStore } = require('../src/store');
const { processInvoice } = require('../src/pipeline');

const root = path.join(__dirname, '..');
const truth = require('../samples/manifest.json').find((s) => s.file === '01_northwind_clean.pdf').truth;
const file = { name: 'closed-po-invoice.pdf', buffer: fs.readFileSync(path.join(root, 'samples', '01_northwind_clean.pdf')), mimetype: 'application/pdf' };
const invoice = { ...truth };
async function submit(store, extraction = invoice) {
  return processInvoice({ file, store, paceMs: 0, extractor: async () => ({ ...extraction }) });
}
function seedPO(store, status, po = 'PO-4501', amount = 12420) {
  store.savePO({ po, vendor_id: 'V001', amount, currency: 'USD', status, description: 'Industrial fasteners, torque wrench set and safety gloves' });
}

(async () => {
  // A currently closed PO blocks approval regardless of the note, without recording a settlement.
  const closed = openStore(':memory:'); seedPO(closed, 'closed');
  const held = await submit(closed);
  assert.strictEqual(held.decision.status, 'needs_review');
  assert.ok(held.decision.actions.includes('Ask procurement to reopen PO-4501 or authorize a replacement PO. Then recheck the invoice.'));
  assert.throws(() => closed.override(held.id, 'approved', 'Procurement approved this'), /Closed PO PO-4501/);
  assert.strictEqual(closed.get(held.id).decision_status, 'needs_review');
  assert.strictEqual(closed.context().consumed['PO-4501'] || 0, 0);

  // Simulate the page being opened while the PO is open, followed by a close before the click.
  const stale = openStore(':memory:'); seedPO(stale, 'open');
  const changedBank = { ...invoice, invoice_number: 'INV-CLOSED-STALE', bank_account_last4: '9999' };
  const staleRun = await submit(stale, changedBank);
  assert.strictEqual(staleRun.decision.status, 'needs_review');
  assert.strictEqual(stale.get(staleRun.id).matched.po, 'PO-4501');
  seedPO(stale, 'closed');
  assert.throws(() => stale.override(staleRun.id, 'approved', 'Note does not bypass current PO status'), /Closed PO PO-4501/);
  assert.strictEqual(stale.get(staleRun.id).decision_status, 'needs_review');
  assert.strictEqual(stale.context().consumed['PO-4501'] || 0, 0);

  // Reopening the referenced PO allows a fresh check, then exactly one explicit approval.
  const reopened = openStore(':memory:'); seedPO(reopened, 'closed');
  const reopenRun = await submit(reopened);
  seedPO(reopened, 'open');
  const rechecked = reopened.recheck(reopenRun.id, { note: 'Procurement reopened PO-4501', reviewer: 'Procurement' });
  assert.strictEqual(rechecked.decision_status, 'needs_review', 'recheck preserves the manual approval step');
  assert.strictEqual(rechecked.procurement.recheck_ready, true);
  assert.strictEqual(rechecked.extracted.po_reference, 'PO-4501');
  assert.strictEqual(rechecked.matched.po, 'PO-4501');
  assert.ok(rechecked.checks.every((c) => !['review', 'reject', 'info_needed'].includes(c.outcome)));
  reopened.override(reopenRun.id, 'approved', 'Reviewed after procurement recheck');
  assert.strictEqual(reopened.context().consumed['PO-4501'], 12420);
  assert.throws(() => reopened.override(reopenRun.id, 'approved', 'retry'), /waiting for a person/);
  assert.strictEqual(reopened.context().consumed['PO-4501'], 12420);

  // A named replacement is explicit and auditable; the extraction retains the PO printed on the invoice.
  const replacement = openStore(':memory:'); seedPO(replacement, 'closed'); seedPO(replacement, 'open', 'PO-4602');
  const replacementRun = await submit(replacement);
  assert.throws(() => replacement.recheck(replacementRun.id, { replacementPo: 'PO-4602' }), /authorization in the note/);
  assert.strictEqual(replacement.get(replacementRun.id).extracted.po_reference, 'PO-4501');
  const replacementChecked = replacement.recheck(replacementRun.id, { replacementPo: 'PO-4602', note: 'Procurement authorized PO-4602', reviewer: 'Procurement' });
  assert.strictEqual(replacementChecked.procurement.recheck_ready, true);
  assert.strictEqual(replacementChecked.extracted.po_reference, 'PO-4501');
  assert.strictEqual(replacementChecked.matched.po, 'PO-4602');
  assert.strictEqual(replacementChecked.procurement.authorized_po, 'PO-4602');
  assert.strictEqual(replacementChecked.procurement.history[0].authorized_replacement_po, 'PO-4602');
  replacement.override(replacementRun.id, 'approved', 'Approved against authorized replacement');
  assert.strictEqual(replacement.context().consumed['PO-4501'] || 0, 0);
  assert.strictEqual(replacement.context().consumed['PO-4602'], 12420);

  // Even after reopening, a separate unresolved bank check means the recheck is not approval-eligible.
  const otherHold = openStore(':memory:'); seedPO(otherHold, 'closed');
  // Keep the source-supported invoice number; only change the bank finding under test.
  const bankRun = await submit(otherHold, { ...invoice, bank_account_last4: '9999' });
  seedPO(otherHold, 'open');
  const bankRecheck = otherHold.recheck(bankRun.id);
  assert.strictEqual(bankRecheck.procurement.recheck_ready, true, 'current procurement checks pass while the remaining bank finding requires separate reviewer evidence');
  assert.ok(bankRecheck.checks.some((c) => c.id === 'bank' && c.outcome === 'review'));
  assert.throws(() => otherHold.override(bankRun.id, 'approved', 'Should not bypass other unresolved check'), /trusted vendor contact|confirmed/i);
  assert.strictEqual(otherHold.context().consumed['PO-4501'] || 0, 0);

  for (const db of [closed, stale, reopened, replacement, otherHold]) db.close();
  console.log('PASS  closed PO reviewer block, stale status check, procurement recheck/replacement audit, all-check eligibility, and one-time balance effect');
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
