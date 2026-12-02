const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { openStore } = require('../src/store');
const { processInvoice } = require('../src/pipeline');
const { replay } = require('../src/replay');

const samples = require('../samples/manifest.json');
const clean = samples.find((s) => s.file === '01_northwind_clean.pdf').truth;
const dir = path.join(__dirname, 'fixtures');
const files = {
  missing: { name: '01_missing_currency.pdf', mimetype: 'application/pdf', buffer: fs.readFileSync(path.join(dir, '01_missing_currency.pdf')) },
  corrected: { name: '02_corrected_USD.pdf', mimetype: 'application/pdf', buffer: fs.readFileSync(path.join(dir, '02_corrected_USD.pdf')) },
};
function textInvoicePdf(invoiceNo, amount, includeDate = true) {
  const lines = ['Northwind Industrial Supply Inc.', `Invoice No: ${invoiceNo}`, ...(includeDate ? ['Invoice Date: 03 November 2026'] : []), 'PO Number: PO-4501', `Total Due (USD): ${Number(amount).toLocaleString('en-US', { minimumFractionDigits: 2 })}`];
  const esc = (s) => String(s).replace(/([\\()])/g, '\\$1');
  const stream = Buffer.from(lines.map((line, i) => `BT /F1 12 Tf 50 ${750 - i * 28} Td (${esc(line)}) Tj ET`).join('\n'));
  const objects = [null, Buffer.from('<< /Type /Catalog /Pages 2 0 R >>'), Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>'), Buffer.from('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>'), Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'), Buffer.concat([Buffer.from(`<< /Length ${stream.length} >>\nstream\n`), stream, Buffer.from('\nendstream')])];
  const chunks = [Buffer.from('%PDF-1.4\n')], offsets = [0]; let pos = chunks[0].length;
  for (let i = 1; i < objects.length; i++) { offsets[i] = pos; const b = Buffer.concat([Buffer.from(`${i} 0 obj\n`), objects[i], Buffer.from('\nendobj\n')]); chunks.push(b); pos += b.length; }
  const xref = pos;
  chunks.push(Buffer.from(`xref\n0 ${objects.length}\n0000000000 65535 f \n${offsets.slice(1).map((v) => `${String(v).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`));
  return Buffer.concat(chunks);
}
const missing = { ...clean }; delete missing.currency;
const corrected = { ...clean, invoice_number: 'INV-88213', currency: 'USD' };
const mainDb = path.join(os.tmpdir(), `invoicedesk-correction-${process.pid}-${crypto.randomBytes(4).toString('hex')}.db`);
async function submit(store, kind, extraction, revisionOf = null, file = files[kind]) {
  return processInvoice({ file, revisionOf, store, paceMs: 0, extractor: async () => ({ ...extraction }) });
}
async function uploadPdf(store, kind, revisionOf = null) {
  return processInvoice({ file: files[kind], revisionOf, store, paceMs: 0 });
}

(async () => {
  // One database/store for the full acceptance sequence; no reset between uploads.
  process.env.DB_FILE = mainDb;
  process.env.ADMIN_KEY = 'correction-test-key';
  process.env.EXTRACTOR = 'offline';
  process.env.OPENAI_API_KEY = '';
  process.env.DATA_SOURCES_CONFIG = path.join(os.tmpdir(), `invoicedesk-no-data-sources-${process.pid}.json`);
  const store = openStore(mainDb);
  // Reproduce ordinary uploads from the two real PDFs using the app's offline reader.
  const actualUploadStore = openStore(':memory:');
  const actualHold = await uploadPdf(actualUploadStore, 'missing');
  const actualCorrection = await uploadPdf(actualUploadStore, 'corrected');
  const actualResend = await uploadPdf(actualUploadStore, 'corrected');
  assert.strictEqual(actualHold.decision.status, 'needs_info');
  assert.strictEqual(actualCorrection.decision.status, 'approved');
  assert.strictEqual(actualCorrection.revision_of, actualHold.id);
  assert.strictEqual(actualResend.decision.status, 'rejected');
  assert.match(actualResend.checks.find((c) => c.id === 'duplicate')?.detail || '', /approved version/i);
  assert.strictEqual(actualUploadStore.purchaseOrders.find((p) => p.po === 'PO-4501').amount - actualUploadStore.context().consumed['PO-4501'], 0);

  const first = await submit(store, 'missing', missing);
  assert.strictEqual(first.decision.status, 'needs_info');
  assert.strictEqual(store.get(first.id).decision_status, 'needs_info', 'capture the earlier case status before the ordinary corrected upload');
  assert.ok(first.decision.reasons.some((r) => /currency.*missing|missing.*currency/i.test(r)));
  const originalReason = store.get(first.id).decision.reasons[0];
  assert.strictEqual(store.context().consumed['PO-4501'] || 0, 0);
  assert.strictEqual(store.context().purchaseOrders.find((p) => p.po === 'PO-4501').amount, 12420);
  assert.strictEqual(store.context().purchaseOrders.find((p) => p.po === 'PO-4501').amount - (store.context().consumed['PO-4501'] || 0), 12420);

  const second = await submit(store, 'corrected', corrected);
  assert.strictEqual(second.decision.status, 'approved', 'corrected USD upload should be recognized as a revision and rerun against the current PO balance');
  assert.strictEqual(second.revision_of, first.id);
  assert.strictEqual(store.get(second.id).revision_of, first.id);
  assert.strictEqual(store.get(first.id).superseded_by, second.id);
  assert.strictEqual(store.get(first.id).decision.reasons[0], originalReason, 'the first submission and its original hold reason must remain preserved');
  assert.strictEqual(store.getFile(first.id).name, files.missing.name);
  assert.strictEqual(store.getFile(second.id).name, files.corrected.name);
  assert.strictEqual(store.context().consumed['PO-4501'], 12420);
  assert.strictEqual(store.context().purchaseOrders.find((p) => p.po === 'PO-4501').amount - store.context().consumed['PO-4501'], 0);
  assert.strictEqual(store.context().history.filter((h) => h.decision === 'approved' && h.vendor_id === second.matched.vendor_id && h.invoice_number_norm === '88213').length, 1);

  const third = await submit(store, 'corrected', corrected);
  assert.strictEqual(third.decision.status, 'rejected', 'a repeat of the approved correction must be blocked as already processed');
  const duplicateReason = third.checks.find((c) => c.id === 'duplicate' && c.outcome === 'reject')?.detail;
  assert.match(duplicateReason, /approved version.*No second approval/i, 'capture the exact duplicate-block reason');
  assert.strictEqual(store.context().consumed['PO-4501'], 12420);
  assert.strictEqual(store.context().purchaseOrders.find((p) => p.po === 'PO-4501').amount - store.context().consumed['PO-4501'], 0);

  const { handle, store: apiStore } = require('../src/server');
  const { Readable } = require('stream');
  const req = Readable.from([Buffer.from(JSON.stringify({ status: 'approved', note: 'stale reviewer action' }))]);
  Object.assign(req, { method: 'POST', url: `/api/runs/${first.id}/override`, headers: { 'content-type': 'application/json', 'x-admin-key': 'correction-test-key' }, socket: { remoteAddress: '127.0.0.1' } });
  const res = { writeHead(status, headers) { this.statusCode = status; this.headers = headers; }, end(body) { this.body = String(body || ''); } };
  await handle(req, res);
  const reviewerError = JSON.parse(res.body);
  assert.strictEqual(res.statusCode, 400);
  assert.match(reviewerError.error, /superseded/i);
  assert.strictEqual(store.context().consumed['PO-4501'], 12420);
  const history = store.list(20);
  assert.ok(history.find((r) => r.id === second.id).revision_of === first.id, 'History must expose the revision link');
  assert.ok(history.find((r) => r.id === first.id).superseded_by === second.id, 'History must expose the superseded link');
  const replayed = replay(store);
  assert.strictEqual(replayed.rows.find((r) => r.id === first.id).after, 'needs_info');
  assert.strictEqual(replayed.rows.find((r) => r.id === second.id).after, 'approved');
  assert.strictEqual(replayed.rows.find((r) => r.id === third.id).after, 'rejected');
  assert.strictEqual(store.context().consumed['PO-4501'], 12420, 'replay must not modify stored balance effects');

  // Separate fresh store: a valid, different invoice consumes part of the PO before correction.
  const partialStore = openStore(':memory:');
  const held = await submit(partialStore, 'missing', missing);
  const partialFile = { name: 'partial_northwind.pdf', mimetype: 'application/pdf', buffer: textInvoicePdf('INV-88214', 5000) };
  const partial = await submit(partialStore, 'corrected', { ...clean, invoice_number: 'INV-88214', total: 5000, subtotal: 5000, tax: 0, currency: 'USD' }, null, partialFile);
  assert.strictEqual(partial.decision.status, 'approved');
  assert.strictEqual(partialStore.context().consumed['PO-4501'], 5000);
  const overBalanceCorrection = await submit(partialStore, 'corrected', corrected);
  assert.strictEqual(overBalanceCorrection.revision_of, held.id, 'correction must remain linked despite changed PO availability');
  assert.strictEqual(overBalanceCorrection.decision.status, 'needs_review');
  assert.ok(overBalanceCorrection.decision.reasons.some((r) => /exceeds|over the|left on PO-4501/i.test(r)), 'review reason must identify the remaining-balance overage');
  assert.strictEqual(partialStore.context().consumed['PO-4501'], 5000, 'held correction must not consume PO balance');
  const partialReplay = replay(partialStore);
  assert.strictEqual(partialReplay.rows.find((r) => r.id === partial.id).after, 'approved');
  assert.strictEqual(partialReplay.rows.find((r) => r.id === overBalanceCorrection.id).after, 'needs_review');
  assert.strictEqual(partialStore.context().consumed['PO-4501'], 5000, 'replay must not change balances');

  const resendStore = openStore(':memory:');
  const heldAgain = await submit(resendStore, 'missing', missing);
  const incompleteResend = await submit(resendStore, 'missing', missing);
  assert.strictEqual(incompleteResend.decision.status, 'needs_info');
  assert.strictEqual(incompleteResend.duplicate_of, heldAgain.id);
  assert.strictEqual(resendStore.get(incompleteResend.id).actionable, false);
  assert.strictEqual(resendStore.context().consumed['PO-4501'] || 0, 0);
  const afterResendCorrection = await submit(resendStore, 'corrected', corrected);
  assert.strictEqual(afterResendCorrection.decision.status, 'approved');
  assert.strictEqual(afterResendCorrection.revision_of, heldAgain.id);

  // Ordinary upload correction for a requested required field (not only currency) should revise cleanly.
  const dateStore = openStore(':memory:');
  const noDate = { ...clean, invoice_number: 'INV-88220' }; delete noDate.invoice_date;
  const noDateFile = { name: 'northwind_no_date.pdf', mimetype: 'application/pdf', buffer: textInvoicePdf('INV-88220', 12420, false) };
  const withDateFile = { name: 'northwind_with_date.pdf', mimetype: 'application/pdf', buffer: textInvoicePdf('INV-88220', 12420, true) };
  const dateHold = await submit(dateStore, 'missing', noDate, null, noDateFile);
  assert.strictEqual(dateHold.decision.status, 'needs_info');
  const dateCorrection = await submit(dateStore, 'corrected', { ...clean, invoice_number: 'INV-88220' }, null, withDateFile);
  assert.strictEqual(dateCorrection.revision_of, dateHold.id, 'ordinary upload should find the unique earlier case automatically');
  assert.strictEqual(dateCorrection.decision.status, 'approved', 'supplying the requested invoice date should clear the hold when other checks pass');

  // The Earlier case selector sends an explicit revision ID and must follow the same checks.
  const selectorStore = openStore(':memory:');
  const selectorHold = await uploadPdf(selectorStore, 'missing');
  const selectorCorrection = await uploadPdf(selectorStore, 'corrected', selectorHold.id);
  assert.strictEqual(selectorCorrection.revision_of, selectorHold.id);
  assert.strictEqual(selectorCorrection.decision.status, 'approved');
  assert.strictEqual(selectorStore.context().consumed['PO-4501'], 12420);

  // A technical reading failure has no identity fields to join; a later retry is not blocked by it.
  const retryStore = openStore(':memory:');
  const technical = await processInvoice({ file: files.corrected, store: retryStore, paceMs: 0, extractor: async () => { throw new Error('temporary reader timeout'); } });
  assert.strictEqual(technical.decision.status, 'needs_review');
  assert.match(technical.decision.reasons[0], /Automatic reading failed/i);
  const retry = await submit(retryStore, 'corrected', corrected);
  assert.strictEqual(retry.decision.status, 'approved');
  assert.strictEqual(retryStore.context().consumed['PO-4501'], 12420);

  const reasonStore = openStore(':memory:');
  const bankFile = { name: 'northwind_bank_change.pdf', mimetype: 'application/pdf', buffer: textInvoicePdf('INV-88221', clean.total) };
  const bankNotice = { ...clean, invoice_number: 'INV-88221', notes: 'Our bank details have changed. Please use the updated account for this payment.' };
  const bankHold = await submit(reasonStore, 'corrected', bankNotice, null, bankFile);
  assert.strictEqual(bankHold.decision.status, 'needs_review');
  reasonStore.override(bankHold.id, 'rejected', 'Bank change remains unverified by a trusted contact.');
  const bankResend = await submit(reasonStore, 'corrected', bankNotice, null, bankFile);
  const preservedReason = bankResend.checks.find((c) => c.id === 'duplicate' && c.outcome === 'reject')?.detail;
  assert.match(preservedReason, /Earlier case reason: Bank change remains unverified/i, 'a resend must retain the human rejection reason');
  assert.strictEqual(bankResend.decision.status, 'rejected');
  const changedFile = { name: 'northwind_bank_change_amount_changed.pdf', mimetype: 'application/pdf', buffer: textInvoicePdf('INV-88221', clean.total + 10) };
  const changedRejected = await submit(reasonStore, 'corrected', { ...clean, invoice_number: 'INV-88221', total: clean.total + 10, subtotal: clean.subtotal + 10, notes: 'Our bank details remain unchanged.' }, null, changedFile);
  assert.strictEqual(changedRejected.revision_of, bankHold.id, 'a changed invoice should link to the earlier rejected case');
  assert.strictEqual(changedRejected.decision.status, 'needs_review', 'a material change after rejection must be compared by a person');
  assert.ok(changedRejected.checks.some((c) => c.id === 'revision' && /changed materially/.test(c.detail) && /Bank change remains unverified/.test(c.detail)), 'the revision review must retain the earlier human reason');

  const euroStore = openStore(':memory:');
  await submit(euroStore, 'missing', missing);
  const euroCorrection = await submit(euroStore, 'corrected', { ...corrected, currency: 'EUR' });
  assert.strictEqual(euroCorrection.decision.status, 'needs_review');
  assert.ok(euroCorrection.decision.reasons.some((r) => /currency/i.test(r) && /USD|PO-4501/i.test(r)));
  assert.strictEqual(euroStore.context().consumed['PO-4501'] || 0, 0);

  const changedStore = openStore(':memory:');
  await submit(changedStore, 'missing', missing);
  const changedAmountFile = { name: '02_corrected_changed_total.pdf', mimetype: 'application/pdf', buffer: textInvoicePdf('INV-88213', 12421) };
  const changedCorrection = await submit(changedStore, 'corrected', { ...corrected, total: 12421 }, null, changedAmountFile);
  assert.strictEqual(changedCorrection.decision.status, 'needs_review');
  assert.ok(changedCorrection.decision.reasons.some((r) => /total changed \(12420 → 12421\)/i.test(r)), 'review must show the material field that changed');
  assert.strictEqual(changedStore.context().consumed['PO-4501'] || 0, 0);

  store.close(); apiStore.close(); actualUploadStore.close(); dateStore.close(); selectorStore.close(); retryStore.close(); reasonStore.close();
  for (const suffix of ['', '-wal', '-shm']) { try { fs.unlinkSync(mainDb + suffix); } catch { /* already absent */ } }
  console.log('PASS  corrected invoice revision sequence, duplicate and resend blocking, reviewer endpoint guard, replay, competing PO balance, and currency mismatch handling');
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
