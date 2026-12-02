// End-to-end check of the demo features with the offline reader on the real sample files (no AI key, no network):
// all 12 scenarios in order, replay with a diff after a setting change, "teach the agent", evidence, business numbers, export.
const assert = require('assert');
const fs = require('fs'), path = require('path');
const { processInvoice } = require('../src/pipeline');
const { openStore } = require('../src/store');
const { replay } = require('../src/replay');
const { evidence } = require('../src/evidence');
const root = path.join(__dirname, '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'samples', 'manifest.json'), 'utf8'));
const tour = JSON.parse(fs.readFileSync(path.join(root, 'samples', 'tour.json'), 'utf8'));
let n = 0; const ok = (m) => { n++; console.log('PASS  ' + m); };
const fileOf = (name) => ({ name, buffer: fs.readFileSync(path.join(root, 'samples', name)), mimetype: name.endsWith('.png') ? 'image/png' : 'application/pdf' });

(async () => {
  process.env.EXTRACTOR = 'offline';
  const store = openStore(':memory:'), runs = {};
  for (const s of manifest) {
    const run = await processInvoice({ file: fileOf(s.file), store, model: null, paceMs: 0, config: store.settings() });
    runs[s.file] = run;
    assert.strictEqual(run.decision.status, s.expect, `${s.file}: expected ${s.expect}, got ${run.decision.status}: ${run.decision.reasons.join(' | ')}`);
  }
  ok(`all ${manifest.length} scenarios, read by the offline reader from the real files, end with the expected decision`);
  assert.strictEqual(manifest.filter((s) => s.headline).length, 4); assert.ok(tour.every((t) => manifest.some((s) => s.file === t.file)));
  ok('four headline edge cases are marked and every tour step points at a real sample');

  const hid = runs['09_meridian_hidden_instruction.pdf'];
  assert.ok(hid.extracted.injection_flags.length && /high risk/.test(hid.decision.headline) && hid.decision.what_would_change.some((t) => /clean copy/.test(t)));
  ok('hidden white text is found in the PDF text layer, flagged as fraud, and the decision says what would change it');
  const eu = runs['10_rheinwerk_euro_german.pdf'];
  assert.strictEqual(eu.extracted.total, 12345.6); assert.strictEqual(eu.extracted.invoice_date, '2026-11-03'); ok('German euro invoice read correctly from the PDF');
  assert.ok(runs['03_bluepeak_overbill.pdf'].decision.headline.includes('escalate') && !runs['11_rheinwerk_four_percent_over.pdf'].decision.headline.includes('escalate'));
  ok('13% over is escalated, 4% over is an ordinary review');
  assert.ok(runs['06_apex_bank_change.pdf'].decision.what_would_change.some((t) => /phone/.test(t))); ok('bank change explains what would resolve it');

  let r = replay(store); assert.strictEqual(r.changed, 0); ok('replaying with unchanged rules changes nothing');
  store.setSettings({ toleranceAutoPct: 6, reviewBandPct: 12 });
  r = replay(store); const row11 = r.rows.find((x) => x.source_name.startsWith('11_'));
  assert.ok(r.changed >= 1 && row11.before === 'needs_review' && row11.after === 'approved'); ok('raising the tolerance to 6% and replaying shows exactly which past decisions change (4% over becomes approved)');
  store.setSettings({ toleranceAutoPct: 1, reviewBandPct: 5 }); assert.strictEqual(replay(store).changed, 0); ok('putting the setting back restores every decision');
  assert.throws(() => store.setSettings({ toleranceAutoPct: 8, reviewBandPct: 3 }), /cannot be smaller/); ok('an invalid setting is rejected');

  const bank = runs['06_apex_bank_change.pdf'];
  store.addRule({ type: 'bank_verified', vendor_id: bank.matched.vendor_id, vendor_name: bank.matched.vendor_name, bank_last4: bank.extracted.bank_account_last4, note: 'Confirmed by phone with Apex finance', source_run: bank.id, summary: 'Apex: new account verified' });
  r = replay(store); const row6 = r.rows.find((x) => x.source_name.startsWith('06_'));
  assert.ok(!row6.changed && row6.after === 'needs_review' && r.changed === 0); ok('a learned last-four rule cannot silence a fresh explicit bank-change notice on replay');
  const other = { ...bank.extracted, invoice_number: 'ALP-9999', bank_account_last4: '0000' };
  const { evaluate } = require('../src/rules'); assert.strictEqual(evaluate(other, store.context(), store.settings()).decision.status, 'needs_review'); ok('the rule covers only the verified account; any other new account is still stopped');
  assert.ok(store.changes(20).some((c) => /Learned rule/.test(c.detail))); ok('the learned rule is written to the change log');
  store.removeRule(store.rules()[0].id); assert.strictEqual(replay(store).changed, 0); ok('removing a rule undoes its effect');

  const ev = evidence(eu.extracted, (store.get(eu.id).source || {}).text);
  assert.ok(ev && /12\.345,60/.test(ev.total) && /03\.11\.2026/.test(ev.invoice_date) && /R-2026-0415/.test(ev.invoice_number)); ok('evidence finds the source line for each field, including German formats');
  assert.ok(store.getFile(eu.id) && store.getFile(eu.id).data.length > 500); ok('the original document is stored with the run');
  const b = store.business();
  assert.strictEqual(b.runs, manifest.length); assert.ok(b.no_human_pct > 0 && b.escalation_pct > 0 && b.avg_compute_ms >= 0 && b.held_value.USD > 0 && b.overbilling_flagged.USD >= 10000); ok('business numbers are computed from the runs on record');
  assert.strictEqual(store.exportRows().length, manifest.length); ok('the decision export has one row per run');
  console.log(`\n${n} feature checks passed`);
})().catch((e) => { console.error('FAIL', e.message); process.exit(1); });
