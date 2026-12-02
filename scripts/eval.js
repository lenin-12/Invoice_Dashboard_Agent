// Runs all sample invoices through the REAL pipeline with your OpenAI key and compares both the extracted fields
// and the final decision with the ground truth. Use it to see how well the AI reads each document.
//   node scripts/eval.js            (uses an in-memory database; nothing is saved)
require('dotenv').config();
const fs = require('fs'), path = require('path');
const { processInvoice } = require('../src/pipeline');
const { openStore } = require('../src/store');
const extractLib = require('../src/extract');
const { createModel } = extractLib;
const { normInvoiceNo, normPo, normName } = require('../src/rules');
const root = path.join(__dirname, '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'samples', 'manifest.json'), 'utf8'));

const same = {
  vendor_name: (a, b) => normName(a) === normName(b) || (normName(a) && normName(b) && (normName(a).includes(normName(b)) || normName(b).includes(normName(a)))),
  invoice_number: (a, b) => (a == null && b == null) || normInvoiceNo(a) === normInvoiceNo(b),
  po_reference: (a, b) => (a == null && b == null) || normPo(a) === normPo(b),
  total: (a, b) => (a == null && b == null) || (a != null && b != null && Math.abs(a - b) < 0.011),
  subtotal: (a, b) => (a == null && b == null) || (a != null && b != null && Math.abs(a - b) < 0.011),
  tax: (a, b) => (a == null && b == null) || (a != null && b != null && Math.abs(a - b) < 0.011),
  invoice_date: (a, b) => a === b, due_date: (a, b) => a === b, currency: (a, b) => (a ?? null) === (b ?? null),
  bank_account_last4: (a, b) => (a == null && b == null) || String(a) === String(b),
};

(async () => {
  const model = createModel();
  const store = openStore(':memory:');
  let fieldsOk = 0, fieldsAll = 0, decisionsOk = 0;
  console.log(`Model: ${process.env.OPENAI_MODEL || 'gpt-4o-mini'}\n`);
  for (const s of manifest) {
    const file = { name: s.file, buffer: fs.readFileSync(path.join(root, 'samples', s.file)), mimetype: s.file.endsWith('.png') ? 'image/png' : 'application/pdf' };
    const t0 = Date.now();
    const run = await processInvoice({ file, store, model, paceMs: 0, extractor: extractLib.extractInvoice });
    const extracted = run.extracted || {};
    const extractionFailed = !Object.keys(extracted).length;
    const diffs = extractionFailed ? [] : Object.keys(same).filter((k) => !same[k](extracted[k], s.truth[k]));
    fieldsAll += extractionFailed ? 0 : Object.keys(same).length; fieldsOk += extractionFailed ? 0 : Object.keys(same).length - diffs.length;
    const good = !extractionFailed && run.decision.status === s.expect; if (good) decisionsOk++;
    console.log(`${good ? 'PASS' : 'FAIL'}  ${s.file.padEnd(30)} engine: AI  decision: ${run.decision.status.padEnd(12)} (expected ${s.expect})  ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    if (extractionFailed) console.log(`        extraction failed: ${run.decision.reasons.join(' | ') || 'no extraction result'}`);
    for (const k of diffs) console.log(`        field ${k}: read ${JSON.stringify(run.extracted[k])}, truth ${JSON.stringify(s.truth[k])}`);
    if (!good && !extractionFailed) console.log('        reasons:', run.decision.reasons.join(' | ') || '(none)');
  }
  console.log(`\nDecisions correct: ${decisionsOk}/${manifest.length}    Fields read correctly: ${fieldsOk}/${fieldsAll} (${Math.round((fieldsOk / fieldsAll) * 100)}%)`);
})().catch((e) => { console.error(e.message); process.exit(1); });
