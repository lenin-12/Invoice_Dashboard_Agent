const assert = require('assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { openStore } = require('../src/store');
const { processInvoice } = require('../src/pipeline');
const { loadConfig, validateTables } = require('../src/master-data');

const root = path.join(__dirname, '..');
const references = validateTables(loadConfig(path.join(root, 'config', 'data-sources.json')));

function makePdf(lines) {
  const esc = (s) => String(s).replace(/([\\()])/g, '\\$1');
  const stream = Buffer.from(lines.map((line, index) => `BT /F1 12 Tf 50 ${750 - index * 28} Td (${esc(line)}) Tj ET`).join('\n'));
  const objects = [null,
    Buffer.from('<< /Type /Catalog /Pages 2 0 R >>'),
    Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>'),
    Buffer.from('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>'),
    Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'),
    Buffer.concat([Buffer.from(`<< /Length ${stream.length} >>\nstream\n`), stream, Buffer.from('\nendstream')])];
  const chunks = [Buffer.from('%PDF-1.4\n')], offsets = [0]; let pos = chunks[0].length;
  for (let index = 1; index < objects.length; index++) { offsets[index] = pos; const part = Buffer.concat([Buffer.from(`${index} 0 obj\n`), objects[index], Buffer.from('\nendobj\n')]); chunks.push(part); pos += part.length; }
  const xref = pos;
  chunks.push(Buffer.from(`xref\n0 ${objects.length}\n0000000000 65535 f \n${offsets.slice(1).map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`));
  return Buffer.concat(chunks);
}

function makeInvoice(vendor, invoiceNumber, po, amount, currency = 'USD') {
  const totalLine = currency ? `Total Due (${currency}): ${Number(amount).toFixed(2)}` : `Total Due: ${Number(amount).toFixed(2)}`;
  const file = { name: `generated-${invoiceNumber}.pdf`, mimetype: 'application/pdf', buffer: makePdf([
    vendor.name, 'INVOICE', `Invoice No: ${invoiceNumber}`, 'Invoice Date: 02 December 2026',
    `PO Number: ${po.po}`, `Description: ${po.description}`, `Subtotal: ${Number(amount).toFixed(2)}`,
    'Sales tax: 0.00', totalLine, `Remit to: Account ending ${vendor.bank_last4}`,
  ]) };
  const extracted = {
    vendor_name: vendor.name, invoice_number: invoiceNumber, invoice_date: '2026-12-02', due_date: '2027-01-01',
    currency, subtotal: Number(amount), tax: 0, total: Number(amount), po_reference: po.po,
    bank_account_last4: vendor.bank_last4, description: po.description, confidence: 0.98, _engine: 'controlled-parameterized-test',
  };
  return { file, extracted };
}

async function upload(store, invoice, revisionOf = null) {
  return processInvoice({ file: invoice.file, store, revisionOf, paceMs: 0, extractor: async () => ({ ...invoice.extracted }) });
}

(async () => {
  const store = openStore(':memory:');
  store.replaceMasterData(references);
  const refs = {
    northwind: { vendor: store.vendors.find((v) => v.id === 'V001'), po: store.purchaseOrders.find((p) => p.po === 'PO-4501') },
    meridian: { vendor: store.vendors.find((v) => v.id === 'V003'), po: store.purchaseOrders.find((p) => p.po === 'PO-6005') },
    cedarline: { vendor: store.vendors.find((v) => v.id === 'V007'), po: store.purchaseOrders.find((p) => p.po === 'PO-6013') },
  };
  const outcomes = [];
  try {
    for (const [name, reference, amount] of [['Meridian', refs.meridian, 321.17], ['Cedarline', refs.cedarline, 432.29]]) {
      const invoiceNumber = `AUTO-${reference.vendor.id}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
      const startBalance = reference.po.amount - (store.context().consumed[reference.po.po] || 0);
      const pendingDoc = makeInvoice(reference.vendor, invoiceNumber, reference.po, amount, null);
      const pending = await upload(store, pendingDoc);
      assert.strictEqual(pending.decision.status, 'needs_info', `${name}: missing currency must be pending`);
      assert.match(pending.decision.reasons.join(' '), /currency.*missing|missing.*currency/i);
      assert.strictEqual(reference.po.amount - (store.context().consumed[reference.po.po] || 0), startBalance);

      const rejectionNote = `${name} reviewer rejected the pending copy until its currency is supplied.`;
      const rejected = store.override(pending.id, 'rejected', rejectionNote, 'Parameterized reviewer');
      assert.strictEqual(rejected.decision_status, 'rejected');
      assert.strictEqual(reference.po.amount - (store.context().consumed[reference.po.po] || 0), startBalance);

      const unchanged = await upload(store, pendingDoc);
      assert.strictEqual(unchanged.decision.status, 'rejected', `${name}: unchanged bytes must retain the rejected final state`);
      const resendReason = unchanged.checks.find((check) => check.id === 'duplicate')?.detail || '';
      assert.match(resendReason, new RegExp(rejectionNote.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
      assert.strictEqual(store.get(unchanged.id).actionable, false);
      assert.strictEqual(reference.po.amount - (store.context().consumed[reference.po.po] || 0), startBalance);

      const correctedDoc = makeInvoice(reference.vendor, invoiceNumber, reference.po, amount, 'USD');
      const corrected = await upload(store, correctedDoc, pending.id);
      assert.strictEqual(corrected.revision_of, pending.id, `${name}: optional selector must link to the earlier rejected pending case`);
      assert.strictEqual(corrected.decision.status, 'approved', `${name}: corrected fields should rerun and pass all checks`);
      assert.match(corrected.checks.find((check) => check.id === 'revision')?.detail || '', /linked to the earlier rejected case.*requested field was supplied/i);
      assert.strictEqual(corrected.checks.find((check) => check.id === 'amount')?.outcome, 'ok');
      const remaining = Math.round((startBalance - amount) * 100) / 100;
      assert.strictEqual(Math.round((reference.po.amount - (store.context().consumed[reference.po.po] || 0)) * 100) / 100, remaining);

      const approvedResend = await upload(store, correctedDoc);
      assert.strictEqual(approvedResend.decision.status, 'rejected');
      const approvedReason = approvedResend.checks.find((check) => check.id === 'duplicate')?.detail || '';
      assert.match(approvedReason, /Already approved/);
      assert.ok(approvedReason.includes(corrected.id));
      assert.strictEqual(Math.round((reference.po.amount - (store.context().consumed[reference.po.po] || 0)) * 100) / 100, remaining);
      outcomes.push({ vendor: name, invoice: invoiceNumber, statuses: [pending.decision.status, rejected.decision_status, unchanged.decision.status, corrected.decision.status, approvedResend.decision.status], po: reference.po.po, before: startBalance, after: remaining });
    }

    // Different invoice numbers on one PO are valid instalments and use the current balance.
    const northwind = refs.northwind;
    const firstInstalmentDoc = makeInvoice(northwind.vendor, `INST-A-${crypto.randomBytes(3).toString('hex')}`, northwind.po, 7000, 'USD');
    const firstInstalment = await upload(store, firstInstalmentDoc);
    assert.strictEqual(firstInstalment.decision.status, 'approved');
    assert.strictEqual(firstInstalment.matched.po_remaining_before, 12420);
    assert.strictEqual(northwind.po.amount - store.context().consumed[northwind.po.po], 5420);
    const secondInstalmentDoc = makeInvoice(northwind.vendor, `INST-B-${crypto.randomBytes(3).toString('hex')}`, northwind.po, 4000, 'USD');
    const secondInstalment = await upload(store, secondInstalmentDoc);
    assert.strictEqual(secondInstalment.decision.status, 'approved');
    assert.strictEqual(secondInstalment.matched.po_remaining_before, 5420);
    assert.match(secondInstalment.checks.find((check) => check.id === 'amount')?.detail || '', /\$4,000\.00 is .* of the \$12,420\.00 PO/);
    assert.strictEqual(northwind.po.amount - store.context().consumed[northwind.po.po], 1420);

    // The same normalized invoice number is independent across two vendor IDs.
    const sharedNumber = `COMMON-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    const sharedMeridian = await upload(store, makeInvoice(refs.meridian.vendor, sharedNumber, refs.meridian.po, 100, 'USD'));
    const sharedCedarline = await upload(store, makeInvoice(refs.cedarline.vendor, sharedNumber, refs.cedarline.po, 100, 'USD'));
    assert.strictEqual(sharedMeridian.decision.status, 'approved');
    assert.strictEqual(sharedCedarline.decision.status, 'approved');
    assert.notStrictEqual(sharedMeridian.matched.vendor_id, sharedCedarline.matched.vendor_id);
    assert.strictEqual(sharedMeridian.checks.find((check) => check.id === 'duplicate')?.outcome, 'ok');
    assert.strictEqual(sharedCedarline.checks.find((check) => check.id === 'duplicate')?.outcome, 'ok');

    // Concurrent identical uploads still commit one effective approval and one balance effect.
    const concurrentDoc = makeInvoice(northwind.vendor, `RACE-${crypto.randomBytes(3).toString('hex').toUpperCase()}`, northwind.po, 200, 'USD');
    const beforeRace = northwind.po.amount - store.context().consumed[northwind.po.po];
    const concurrent = await Promise.all([upload(store, concurrentDoc), upload(store, concurrentDoc)]);
    assert.strictEqual(concurrent.filter((run) => run.decision.status === 'approved').length, 1);
    assert.strictEqual(concurrent.filter((run) => run.decision.status === 'rejected').length, 1);
    assert.strictEqual(northwind.po.amount - store.context().consumed[northwind.po.po], beforeRace - 200);
    const raceChain = store.context().history.filter((entry) => entry.vendor_id === northwind.vendor.id && entry.invoice_number_norm === require('../src/rules').normInvoiceNo(concurrentDoc.extracted.invoice_number));
    assert.strictEqual(raceChain.filter((entry) => entry.effective_decision === 'approved').length, 1);

    console.log('PASS  generic resubmission policy:', JSON.stringify({ vendors: outcomes, samePoInstalments: [firstInstalment.matched.po_remaining_before, secondInstalment.matched.po_remaining_before, northwind.po.amount - store.context().consumed[northwind.po.po]], sameNumberDifferentVendors: [sharedMeridian.decision.status, sharedCedarline.decision.status], concurrentApprovals: concurrent.map((run) => run.decision.status) }));
  } finally { store.close(); }
})().catch((error) => { console.error('FAIL', error); process.exitCode = 1; });
