const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { openStore } = require('../src/store');
const { processInvoice } = require('../src/pipeline');

const root = path.join(__dirname, '..');
const sample = require('../samples/manifest.json').find((s) => s.file === '01_northwind_clean.pdf');
const file = { name: sample.file, buffer: fs.readFileSync(path.join(root, 'samples', sample.file)), mimetype: 'application/pdf' };
const invoice = { ...sample.truth, notes: 'Our bank details have changed. Please verify our updated account.' };
const confirmed = { outcome: 'confirmed', contact_source: 'vendor_master', method: 'phone_call_to_verified_number_on_file', note: 'Confirmed beneficiary name through vendor master contact.' };
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'invoicedesk-bank-verify-'));
const dbPath = path.join(temp, 'isolated.sqlite');

(async () => {
  let store = openStore(dbPath);
  const held = await processInvoice({ file, store, paceMs: 0, extractor: async () => ({ ...invoice }) });
  assert.strictEqual(held.decision.status, 'needs_review');
  assert.ok(held.checks.some((c) => c.id === 'bank_notice' && c.outcome === 'review'));
  assert.strictEqual(store.get(held.id).matched.vendor_bank_last4, '4821');
  assert.strictEqual(store.context().consumed['PO-4501'] || 0, 0);

  assert.throws(() => store.override(held.id, 'approved', 'approved', 'AP Reviewer'), /Approval is blocked by unresolved invoice checks.*Bank change notice/);
  assert.strictEqual(store.get(held.id).decision_status, 'needs_review');
  assert.strictEqual(store.context().consumed['PO-4501'] || 0, 0, 'missing verification cannot consume PO balance');
  assert.throws(() => store.override(held.id, 'approved', '', 'AP Reviewer', { outcome: 'confirmed', contact_source: 'vendor_master', method: 'phone_call_to_verified_number_on_file', note: 'approved' }), /short note or reference/);
  assert.throws(() => store.override(held.id, 'approved', '', 'AP Reviewer', { ...confirmed, note: 'Called +1 415 555 0184 and confirmed.' }), /Do not enter phone numbers/);

  const settled = store.override(held.id, 'approved', '', 'AP Reviewer', confirmed);
  assert.strictEqual(settled.decision_status, 'approved');
  assert.deepStrictEqual(settled.override.verification, confirmed);
  assert.deepStrictEqual(settled.override.po_balance_effect, { po: 'PO-4501', currency: 'USD', invoice_amount: 12420, remaining_before: 12420, remaining_after: 0 });
  assert.strictEqual(store.context().consumed['PO-4501'], 12420);
  assert.throws(() => store.override(held.id, 'approved', '', 'AP Reviewer', confirmed), /waiting for a person/);
  assert.strictEqual(store.context().consumed['PO-4501'], 12420, 'retry cannot deduct twice');
  store.close();

  // Reopening the isolated database is the History refresh persistence check.
  store = openStore(dbPath);
  const historyRun = store.get(held.id);
  assert.strictEqual(historyRun.decision_status, 'approved');
  assert.deepStrictEqual(historyRun.override.verification, confirmed);
  assert.strictEqual(historyRun.override.po_balance_effect.remaining_after, 0);
  store.close();

  const blockedStore = openStore(':memory:');
  blockedStore.savePO({ po: 'PO-4501', vendor_id: 'V001', amount: 11900, currency: 'USD', status: 'open' });
  const blocked = await processInvoice({ file, store: blockedStore, paceMs: 0, extractor: async () => ({ ...invoice }) });
  assert.strictEqual(blocked.decision.status, 'needs_review');
  assert.ok(blocked.checks.some((c) => c.id === 'amount' && c.outcome === 'review'));
  assert.throws(() => blockedStore.override(blocked.id, 'approved', '', 'AP Reviewer', confirmed), /Approval is blocked by unresolved invoice checks.*Amount fits the PO/);
  assert.strictEqual(blockedStore.context().consumed['PO-4501'] || 0, 0);
  blockedStore.savePO({ po: 'PO-4501', vendor_id: 'V001', amount: 12420, currency: 'USD', status: 'open', description: 'Industrial fasteners, torque wrench set and safety gloves' });
  const bankRecheck = blockedStore.recheck(blocked.id, { note: 'Procurement confirmed the corrected PO amount', reviewer: 'Procurement' });
  assert.strictEqual(bankRecheck.procurement.recheck_ready, true, 'recheck can pass the corrected PO while leaving bank verification for the reviewer');
  const bankSettled = blockedStore.override(blocked.id, 'approved', '', 'AP Reviewer', confirmed);
  assert.strictEqual(bankSettled.decision_status, 'approved');
  assert.strictEqual(blockedStore.context().consumed['PO-4501'], 12420);
  blockedStore.close();

  // A second isolated legacy record models pre-feature audit data with no verification object.
  const legacyPath = path.join(temp, 'legacy.sqlite');
  const legacyStore = openStore(legacyPath);
  const legacyRun = await processInvoice({ file, store: legacyStore, paceMs: 0, extractor: async () => ({ ...invoice }) });
  const sqlite = require('better-sqlite3');
  const legacyDb = new sqlite(legacyPath);
  legacyDb.prepare('UPDATE runs SET decision = ?, override_json = ? WHERE id = ?').run('approved', JSON.stringify({ from: 'needs_review', to: 'approved', note: '', reviewer: 'AP reviewer', at: '2025-01-02T03:04:05.000Z' }), legacyRun.id);
  legacyDb.close();
  const old = legacyStore.get(legacyRun.id);
  assert.strictEqual(old.decision_status, 'approved');
  assert.strictEqual(old.override.verification, undefined);
  const ui = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
  assert.ok(ui.includes('Approved manually · verification details not recorded.'), 'legacy manual approvals have an explicit missing-verification label');
  assert.ok(ui.includes('Remaining before decision'), 'stored PO snapshot is labelled as pre-decision');
  assert.ok(ui.includes('Remaining after approval') && ui.includes('r.override?.po_balance_effect?.remaining_after'), 'post-approval evidence is read from committed balance effect');
  legacyStore.close();
  fs.rmSync(temp, { recursive: true, force: true });
  console.log('PASS  bank-change approval requires confirmed verification; isolated PO effect commits once; audit survives reopen; legacy audit remains explicitly unverified');
})().catch((e) => { try { fs.rmSync(temp, { recursive: true, force: true }); } catch {} console.error('FAIL', e); process.exit(1); });
