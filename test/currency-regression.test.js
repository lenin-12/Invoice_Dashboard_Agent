const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { openStore } = require('../src/store');
const { processInvoice } = require('../src/pipeline');
const { replay } = require('../src/replay');

const root = path.join(__dirname, '..');
const sample = require('../samples/manifest.json').find((s) => s.file === '01_northwind_clean.pdf');
const file = { name:sample.file, buffer:fs.readFileSync(path.join(root,'samples',sample.file)), mimetype:'application/pdf' };
const invoice = { ...sample.truth }; delete invoice.currency;

async function processWithExtractedFields(store, extraction) {
  return processInvoice({ file, store, paceMs:0, extractor:async()=>({ ...extraction }) });
}

(async () => {
  const heldStore = openStore(':memory:');
  const held = await processWithExtractedFields(heldStore, invoice);
  const saved = heldStore.get(held.id);
  assert.strictEqual(held.decision.status, 'needs_info', 'missing invoice currency must be information-needed');
  assert.strictEqual(saved.decision_status, 'needs_info', 'the persisted decision must retain the hold');
  assert.ok(held.decision.reasons.some((x) => /invoice currency.*missing|currency.*missing/i.test(x)), 'the reason must identify missing invoice currency');
  const currencyCheck = held.checks.find((c) => c.id === 'currency');
  assert.strictEqual(currencyCheck.outcome, 'info_needed');
  const amountCheck = held.checks.find((c) => c.id === 'amount');
  assert.ok(amountCheck && /pending.*currency|currency.*pending/i.test(amountCheck.detail), 'the amount check must remain pending currency confirmation');
  assert.ok(!/matches the .*PO amount|matches the .*PO/i.test(amountCheck.detail));
  assert.ok(!Object.hasOwn(amountCheck, 'variance') || amountCheck.variance == null, 'pending amount comparison must not contain a numeric variance');
  assert.strictEqual(saved.extracted.currency ?? null, null, 'unknown currency must stay unknown in storage');
  assert.strictEqual(heldStore.list()[0].currency, null, 'the stored currency column and list/API payload must remain null');
  assert.strictEqual(heldStore.context().consumed['PO-4501'] || 0, 0, 'held invoices consume no PO balance');
  assert.strictEqual(held.matched.po_currency, 'USD');
  assert.strictEqual(held.matched.po_remaining_before, 12420);
  assert.strictEqual(heldStore.context().purchaseOrders.find((p) => p.po === 'PO-4501').amount, 12420);
  assert.strictEqual(replay(heldStore).rows.find((r) => r.id === held.id).after, 'needs_info', 'replay must retain the missing-currency hold');
  assert.ok(/Please confirm the currency for invoice INV-88213\./.test(held.decision.vendor_message));
  assert.ok(/12,420\.00/.test(held.decision.vendor_message), 'the vendor message must retain the invoice amount');
  const html = fs.readFileSync(path.join(root,'public','index.html'),'utf8');
  assert.ok(/currency unknown/.test(html) && /currency unknown\)`/.test(html), 'the UI should display a plain amount followed by (currency unknown)');
  assert.ok(/moneyWithCurrency\(m\.po_remaining_before, m\.po_currency\)/.test(html), 'the UI should retain the PO currency label while invoice currency is unknown');
  assert.ok(!/invoiceMoney\([^\n]*currency \|\| 'USD'/.test(html), 'invoice display must not default an unknown currency to USD');
  const invoiceDisplaySource = html.match(/const invoiceMoney = .*?;\n/)[0];
  const invoiceDisplay = new Function('money', `${invoiceDisplaySource}; return invoiceMoney;`)((n,c)=>`${c} ${n}`);
  assert.strictEqual(invoiceDisplay(12420,null), '12,420.00 (currency unknown)');
  const poDisplaySource = html.match(/const moneyWithCurrency = .*?;\n/)[0];
  const poDisplay = new Function(`${poDisplaySource}; return moneyWithCurrency;`)();
  assert.strictEqual(poDisplay(12420,'USD'), 'USD 12,420.00');

  const bankStore = openStore(':memory:');
  const bank = await processWithExtractedFields(bankStore, { ...invoice, notes:`Notice: bank details have changed; use account ending ${invoice.bank_account_last4}.` });
  assert.strictEqual(bank.decision.status, 'needs_review');
  assert.ok(bank.checks.some((c) => c.id === 'bank_notice' && c.outcome === 'review'));
  assert.strictEqual(bank.checks.find((c) => c.id === 'currency').outcome, 'info_needed');

  const duplicateStore = openStore(':memory:');
  const original = await processWithExtractedFields(duplicateStore, { ...invoice, currency:'USD' });
  assert.strictEqual(original.decision.status, 'approved');
  const resend = await processWithExtractedFields(duplicateStore, invoice);
  assert.strictEqual(resend.decision.status, 'rejected');
  assert.ok(resend.checks.some((c) => c.id === 'duplicate' && c.outcome === 'reject'));
  assert.strictEqual(resend.checks.find((c) => c.id === 'currency').outcome, 'info_needed');

  const paidStore = openStore(':memory:');
  const paid = await processWithExtractedFields(paidStore, { ...invoice, currency:'USD' });
  assert.strictEqual(paid.decision.status, 'approved', 'the explicit-USD positive control must approve');
  assert.strictEqual(paidStore.context().consumed['PO-4501'], 12420, 'the explicit-USD control consumes exactly the PO balance');
  console.log('PASS  missing currency is held through pipeline, storage, UI, PO balance, vendor message, and replay; independent bank/duplicate findings retain priority; explicit USD control approves and consumes the balance');
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
