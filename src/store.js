// Persistence: every run is saved so history, duplicate detection, and PO consumption share one store.
// Prefer better-sqlite3; if its native build is missing (common on fresh installs), fall back to Node's built-in SQLite
// so the app still starts. Both expose the same prepare/run/get/all calls used below.
let Database, LOCAL_DB_DRIVER;
try { Database = require('better-sqlite3'); new Database(':memory:').close(); LOCAL_DB_DRIVER = 'better-sqlite3'; }
catch { Database = require('node:sqlite').DatabaseSync; LOCAL_DB_DRIVER = 'node:sqlite'; }
const { TursoSyncDatabase } = require('./turso-sync');
const DB_DRIVER = process.env.TURSO_DATABASE_URL || process.env.TURSO_AUTH_TOKEN ? 'turso' : LOCAL_DB_DRIVER;
const fs = require('fs');
const path = require('path');
const { normInvoiceNo, DEFAULT_CONFIG, evaluate, matchVendor, normPo } = require('./rules');
const { effectiveStatus, canRevise, invoiceChain, classifyChain } = require('./resubmission-policy');
const { groundExtraction } = require('./document-grounding');
const { manualApprovalEligibility, usefulEvidence } = require('./approval-eligibility');
const SEED_VERSION = 2;

const DATA = path.join(__dirname, '..', 'data');
const load = (f) => JSON.parse(fs.readFileSync(path.join(DATA, f), 'utf8'));

function describeTursoInitializationError(error) {
  const message = String(error?.message || error || 'Unknown database error').split('\n')[0];
  const permissionDenied = error?.code === 'BLOCKED' || /SQL write operations are forbidden|write permission|read.only/i.test(message);
  if (permissionDenied) {
    return new Error('Turso connected, but the configured database token cannot write. InvoiceDesk needs read/write access to create its schema and persist invoices. Replace TURSO_AUTH_TOKEN with a full-access database token, then restart. No local database was opened.');
  }
  return new Error(`Could not initialize the configured Turso database: ${message}. No local database was opened.`);
}

function openStore(file) {
  let db;
  if (file == null && (process.env.TURSO_DATABASE_URL || process.env.TURSO_AUTH_TOKEN)) {
    const url = process.env.TURSO_DATABASE_URL, authToken = process.env.TURSO_AUTH_TOKEN;
    if (!url || !authToken) throw new Error('Turso database configuration is incomplete: set both TURSO_DATABASE_URL and TURSO_AUTH_TOKEN. No local database was opened.');
    try { db = new TursoSyncDatabase(url, authToken); }
    catch (error) { throw new Error(`Could not connect to configured Turso database: ${error.message}. No local database was opened.`); }
  } else {
    file ||= process.env.DB_FILE || path.join(DATA, 'invoicedesk.db');
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    db = new Database(file);
  }
  try {
  db.exec(`CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY, created_at TEXT NOT NULL, source_name TEXT, vendor_id TEXT, vendor_name TEXT,
    invoice_number TEXT, invoice_number_norm TEXT, invoice_date TEXT, total REAL, currency TEXT, po TEXT,
    decision TEXT NOT NULL, headline TEXT, duration_ms INTEGER, result_json TEXT NOT NULL, trace_json TEXT NOT NULL, override_json TEXT)`);
  const runColumns = new Set(db.prepare('PRAGMA table_info(runs)').all().map((c) => c.name));
  for (const [name, sql] of [['revision_of', 'TEXT'], ['superseded_by', 'TEXT'], ['duplicate_of', 'TEXT'], ['actionable', 'INTEGER NOT NULL DEFAULT 1'], ['authorized_po', 'TEXT'], ['recheck_ready', 'INTEGER NOT NULL DEFAULT 0'], ['procurement_required', 'INTEGER NOT NULL DEFAULT 0'], ['source_sha256', 'TEXT']]) {
    if (!runColumns.has(name)) db.exec(`ALTER TABLE runs ADD COLUMN ${name} ${sql}`);
  }
  // Vendors and POs live in the database so they can be added, changed and removed from the app. They are seeded from data/*.json the first time.
  db.exec('CREATE TABLE IF NOT EXISTS vendors (id TEXT PRIMARY KEY, json TEXT NOT NULL)');
  db.exec('CREATE TABLE IF NOT EXISTS purchase_orders (po TEXT PRIMARY KEY, json TEXT NOT NULL)');
  db.exec('CREATE TABLE IF NOT EXISTS master_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, detail TEXT NOT NULL)');
  const seed = (table, key, rows) => {
    if (db.isTurso) return db.batch(rows.map((r) => ({ sql: `INSERT OR REPLACE INTO ${table} (${key}, json) VALUES (?, ?)`, args: [r[key], JSON.stringify(r)] })));
    for (const r of rows) db.prepare(`INSERT OR REPLACE INTO ${table} (${key}, json) VALUES (?, ?)`).run(r[key], JSON.stringify(r));
  };
  db.exec('CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)');
  db.exec('CREATE TABLE IF NOT EXISTS learned_rules (id TEXT PRIMARY KEY, json TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1)');
  db.exec('CREATE TABLE IF NOT EXISTS run_files (run_id TEXT PRIMARY KEY, name TEXT, mime TEXT, data BLOB)');
  db.exec(`CREATE TABLE IF NOT EXISTS procurement_rechecks (
    id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, at TEXT NOT NULL,
    original_po_reference TEXT, authorized_replacement_po TEXT, note TEXT, reviewer TEXT,
    outcome TEXT NOT NULL, checks_json TEXT NOT NULL)`);
  db.exec(`CREATE TABLE IF NOT EXISTS settlement_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, at TEXT NOT NULL,
    actor_id TEXT, actor_type TEXT NOT NULL, reviewer_label TEXT,
    action TEXT NOT NULL, outcome TEXT NOT NULL, invoice_number TEXT,
    vendor_id TEXT, po TEXT, reason TEXT NOT NULL)`);
  const metaGet = (k) => { const r = db.prepare('SELECT v FROM meta WHERE k = ?').get(k); return r ? r.v : null; };
  const metaSet = (k, v) => db.prepare('INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)').run(k, String(v));
  const seedNew = (table, key, rows) => {
    const selected = rows.filter((r) => (r.since || 1) > 1);
    if (db.isTurso) return db.batch(selected.map((r) => ({ sql: `INSERT OR IGNORE INTO ${table} (${key}, json) VALUES (?, ?)`, args: [r[key], JSON.stringify(r)] })));
    for (const r of selected) db.prepare(`INSERT OR IGNORE INTO ${table} (${key}, json) VALUES (?, ?)`).run(r[key], JSON.stringify(r));
  };
  const seedTx = (fn) => { db.exec('BEGIN IMMEDIATE'); try { fn(); db.exec('COMMIT'); } catch (error) { try { db.exec('ROLLBACK'); } catch { /* preserve original error */ } throw error; } };
  if (db.prepare('SELECT COUNT(*) AS n FROM vendors').get().n === 0) seedTx(() => { seed('vendors', 'id', load('vendors.json')); seed('purchase_orders', 'po', load('purchase_orders.json')); metaSet('seed_version', SEED_VERSION); });
  else if (Number(metaGet('seed_version') || 1) < SEED_VERSION) seedTx(() => { // older stores receive later demo rows once
    seedNew('vendors', 'id', load('vendors.json')); seedNew('purchase_orders', 'po', load('purchase_orders.json')); metaSet('seed_version', SEED_VERSION);
  });
  const vendors = [], purchaseOrders = []; // same array objects are handed to the rules engine, so they are refreshed in place
  const reload = () => {
    vendors.length = 0; vendors.push(...db.prepare('SELECT json FROM vendors ORDER BY rowid').all().map((r) => JSON.parse(r.json)));
    purchaseOrders.length = 0; purchaseOrders.push(...db.prepare('SELECT json FROM purchase_orders ORDER BY rowid').all().map((r) => JSON.parse(r.json)));
  };
  reload();
  const bad = (msg) => Object.assign(new Error(msg), { code: 'VALIDATION' });
  const text = (v, max) => String(v ?? '').trim().slice(0, max);
  const cleanVendor = (v = {}) => {
    const name = text(v.name, 120); if (!name) throw bad('Vendor name is required.');
    const bank = text(v.bank_last4, 4); if (bank && !/^\d{4}$/.test(bank)) throw bad('Bank last 4 must be exactly 4 digits.');
    let id = text(v.id, 20);
    if (!id) { const n = Math.max(0, ...vendors.map((x) => Number((/^V(\d+)$/.exec(x.id) || [])[1] || 0))) + 1; id = 'V' + String(n).padStart(3, '0'); }
    if (!/^[A-Za-z0-9_-]+$/.test(id)) throw bad('Vendor ID can only use letters, digits, - and _.');
    const aliases = (Array.isArray(v.aliases) ? v.aliases : String(v.aliases || '').split(',')).map((a) => text(a, 120)).filter(Boolean).slice(0, 10);
    return { id, name, aliases, approved: v.approved === true || v.approved === 'true', active: !(v.active === false || v.active === 'false'), bank_last4: bank || null, payment_terms: text(v.payment_terms, 40) || null };
  };
  const cleanPO = (p = {}, vendorIds = vendors.map((v) => v.id)) => {
    const po = text(p.po, 30); if (!/^[A-Za-z0-9._-]{2,30}$/.test(po)) throw bad('PO number is required (letters, digits, - . _).');
    if (!vendorIds.includes(text(p.vendor_id, 20))) throw bad('Choose a vendor that exists.');
    const amount = Number(p.amount); if (!Number.isFinite(amount) || amount <= 0) throw bad('PO amount must be a number above zero.');
    const currency = text(p.currency || 'USD', 3).toUpperCase(); if (!/^[A-Z]{3}$/.test(currency)) throw bad('Currency must be a 3-letter code such as USD.');
    const status = p.status === 'closed' ? 'closed' : 'open';
    return { po, vendor_id: text(p.vendor_id, 20), amount: Math.round(amount * 100) / 100, currency, status, description: text(p.description, 200) };
  };

  // Audit trail for master data: every change that can alter a future decision is written down.
  const log = (detail) => db.prepare('INSERT INTO master_log (at, detail) VALUES (?, ?)').run(new Date().toISOString(), detail);
  const tx = (fn) => { db.exec('BEGIN IMMEDIATE'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { try { db.exec('ROLLBACK'); } catch { /* already rolled back */ } throw e; } };
  const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  const vendorDiff = (o, n) => {
    const d = [];
    if (o.approved !== n.approved) d.push(n.approved ? 'set to approved' : 'set to not approved');
    if ((o.active !== false) !== (n.active !== false)) d.push(n.active === false ? 'deactivated' : 'reactivated');
    if (!same(o.bank_last4, n.bank_last4)) d.push(`bank ending ${o.bank_last4 || 'none'} changed to ${n.bank_last4 || 'none'}`);
    if (o.name !== n.name) d.push(`renamed from ${o.name}`);
    if (!same(o.payment_terms, n.payment_terms)) d.push(`payment terms ${o.payment_terms || 'none'} changed to ${n.payment_terms || 'none'}`);
    if (!same(o.aliases || [], n.aliases || [])) d.push('aliases changed');
    return d;
  };
  const poDiff = (o, n) => {
    const d = [];
    if (o.amount !== n.amount) d.push(`amount ${o.amount} changed to ${n.amount}`);
    if (o.currency !== n.currency) d.push(`currency ${o.currency} changed to ${n.currency}`);
    if (o.vendor_id !== n.vendor_id) d.push(`vendor ${o.vendor_id} changed to ${n.vendor_id}`);
    if (o.status !== n.status) d.push(`status ${o.status} changed to ${n.status}`);
    if (o.description !== n.description) d.push('description changed');
    return d;
  };
  const putVendor = (c) => {
    const old = vendors.find((x) => x.id === c.id);
    db.prepare('INSERT OR REPLACE INTO vendors (id, json) VALUES (?, ?)').run(c.id, JSON.stringify(c));
    if (!old) return 'added';
    const d = vendorDiff(old, c); if (d.length) log(`Vendor ${c.name} (${c.id}): ${d.join('; ')}`); return d.length ? 'changed' : 'same';
  };
  const putPO = (c) => {
    const old = purchaseOrders.find((x) => x.po === c.po);
    db.prepare('INSERT OR REPLACE INTO purchase_orders (po, json) VALUES (?, ?)').run(c.po, JSON.stringify(c));
    if (!old) return 'added';
    const d = poDiff(old, c); if (d.length) log(`PO ${c.po}: ${d.join('; ')}`); return d.length ? 'changed' : 'same';
  };

  const store = {
    vendors, purchaseOrders,
    // Everything the rules engine needs to know about the past.
    context() {
      const rows = db.prepare("SELECT * FROM runs WHERE vendor_id IS NOT NULL AND invoice_number_norm IS NOT NULL AND invoice_number_norm != '' ORDER BY rowid").all();
      const history = rows.map((r) => {
        const j = JSON.parse(r.result_json), extracted = j.extracted || {};
        let settlement = null; try { settlement = r.override_json ? JSON.parse(r.override_json) : null; } catch { /* preserve the engine reason if old audit data is malformed */ }
        const engineDecision = j.decision?.status || r.decision;
        const effectiveDecision = effectiveStatus({ decision: r.decision, override: settlement, effective_decision: settlement?.to });
        const engineReason = j.decision?.reasons?.[0] || j.decision?.headline || null;
        return { run_id: r.id, created_at: r.created_at, vendor_id: r.vendor_id, vendor_name: r.vendor_name, invoice_number: r.invoice_number, invoice_number_norm: r.invoice_number_norm, invoice_date: r.invoice_date, total: r.total, currency: r.currency, po: r.po, decision: effectiveDecision, effective_decision: effectiveDecision, engine_decision: engineDecision,
          extracted, source_sha256: r.source_sha256 || null, revision_of: r.revision_of || extracted.revision_of || null, superseded_by: r.superseded_by || null, duplicate_of: r.duplicate_of || extracted.duplicate_of || null, actionable: r.actionable !== 0,
          bank_account_last4: extracted.bank_account_last4 || null, engine_reason: engineReason, reason: settlement?.note || engineReason, settled_by_person: !!settlement };
      });
      const consumed = {};
      for (const r of db.prepare('SELECT po, total, decision, override_json FROM runs WHERE po IS NOT NULL').all()) {
        let settlement = null; try { settlement = r.override_json ? JSON.parse(r.override_json) : null; } catch { /* use persisted decision for malformed legacy settlement data */ }
        if (effectiveStatus({ decision: r.decision, override: settlement }) === 'approved') consumed[r.po] = (consumed[r.po] || 0) + Number(r.total || 0);
      }
      return { vendors, purchaseOrders, history, consumed, rules: store.rules() };
    },
    // Resolve a submission against every version of the matched vendor/invoice chain.
    prepareSubmission(x, selectedCase = null, sourceSha256 = null) {
      const vendor = matchVendor(x.vendor_name, vendors).vendor;
      const invoice_number_norm = normInvoiceNo(x.invoice_number);
      if (!vendor || !invoice_number_norm) return {};
      const chain = invoiceChain(store.context().history, vendor.id, invoice_number_norm);
      const classification = classifyChain(chain, sourceSha256);
      if (classification.kind === 'already_approved') return { already_approved: true, approved_run_id: classification.approved_version.run_id };
      if (classification.kind === 'new_invoice') return { kind: 'new_invoice' };
      if (!selectedCase && classification.kind === 'selection_required') return { ambiguous: true, candidate_ids: classification.candidates.map((entry) => entry.run_id) };
      if (!selectedCase && classification.kind === 'unchanged_resend') return { duplicate_of: classification.prior_version.run_id, non_actionable: true };
      const activeVersions = chain.filter(canRevise);
      const active = selectedCase ? activeVersions.find((h) => h.run_id === selectedCase) : classification.prior_version;
      if (selectedCase && !active && activeVersions.length) return { kind: 'selection_required', candidates: activeVersions.map((entry) => entry.run_id) };
      if (!active) return { kind: 'new_invoice' };
      if (selectedCase && sourceSha256 && active.source_sha256 === sourceSha256) return { duplicate_of: active.run_id, non_actionable: true };
      const j = db.prepare('SELECT result_json FROM runs WHERE id = ?').get(active.run_id);
      const prior = JSON.parse(j.result_json).extracted || {};
      const priorChecks = JSON.parse(j.result_json).checks || [];
      const normText = (v) => String(v || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim().replace(/\s+/g, ' ');
      const money = (v) => v == null || v === '' || !Number.isFinite(Number(v)) ? null : Math.round(Number(v) * 100);
      const comparableChanges = [];
      const compare = (label, a, b, normalize = (v) => v) => {
        if (a == null || a === '' || b == null || b === '') return;
        if (normalize(a) !== normalize(b)) comparableChanges.push(`${label} changed (${String(a)} → ${String(b)})`);
      };
      compare('total', prior.total, x.total, money);
      compare('subtotal', prior.subtotal, x.subtotal, money);
      compare('tax', prior.tax, x.tax, money);
      compare('PO', prior.po_reference, x.po_reference, (v) => normPo(v) || normText(v));
      compare('bank details', prior.bank_account_last4, x.bank_account_last4, (v) => String(v).replace(/\D/g, '').slice(-4));
      compare('invoice date', prior.invoice_date, x.invoice_date, (v) => { const d = new Date(v); return Number.isNaN(+d) ? normText(v) : d.toISOString().slice(0, 10); });
      compare('due date', prior.due_date, x.due_date, (v) => { const d = new Date(v); return Number.isNaN(+d) ? normText(v) : d.toISOString().slice(0, 10); });
      if (String(prior.currency || '').trim() && String(x.currency || '').trim()) compare('currency', prior.currency, x.currency, (v) => String(v).trim().toUpperCase());
      compare('line items', prior.line_items, x.line_items, (v) => JSON.stringify((Array.isArray(v) ? v : []).map((l) => ({ description: normText(l.description), quantity: money(l.quantity), unit_price: money(l.unit_price), amount: money(l.amount) })).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))));
      if (prior.description && x.description) compare('description', prior.description, x.description, normText);
      const requestedChecks = active.engine_decision === 'needs_info' ? priorChecks.filter((c) => c.outcome === 'info_needed') : [];
      const suppliesRequestedField = (name) => {
        const n = normText(name).replace(/^a clearer /, '');
        if (/currency/.test(n)) return /^[A-Z]{3}$/.test(String(x.currency || '').trim().toUpperCase());
        if (/\bpo\b|purchase order/.test(n)) return !!String(x.po_reference || '').trim();
        if (/vendor/.test(n)) return !!String(x.vendor_name || '').trim();
        if (/invoice number|number/.test(n)) return !!String(x.invoice_number || '').trim();
        if (/date/.test(n)) return !!String(x.invoice_date || '').trim();
        if (/total|amount/.test(n)) return x.total != null && Number.isFinite(Number(x.total));
        if (/bank|account/.test(n)) return /^\d{4}$/.test(String(x.bank_account_last4 || '').replace(/\D/g, '').slice(-4));
        if (/line item|description/.test(n)) return !!(Array.isArray(x.line_items) && x.line_items.length);
        return false;
      };
      const resolvesRequest = requestedChecks.some((c) => (c.missing || []).some(suppliesRequestedField)
        || (c.id === 'currency' && suppliesRequestedField('currency'))
        || (c.id === 'po' && suppliesRequestedField('PO number')));
      if (active.engine_decision === 'needs_info' && !resolvesRequest && comparableChanges.length === 0) return { duplicate_of: active.run_id, non_actionable: true };
      if (active.decision !== 'needs_info' && !resolvesRequest && comparableChanges.length === 0) return { duplicate_of: active.run_id, non_actionable: true };
      return { kind: 'revision', prior_version: active.run_id, revision_of: active.run_id, revision_changes: comparableChanges, revision_resolves_info: resolvesRequest, revision_prior_reason: active.reason || null };
    },
    save(run) {
      let x = run.extracted || {};
      tx(() => {
        // Re-evaluate while holding SQLite's write lock. This closes the gap between an earlier
        // rules pass and commit when another run has consumed the PO or approved this chain.
        if (Object.keys(x).length) {
          try {
            const hasSourceKind = !!run.source && typeof run.source.kind === 'string';
            const documentText = hasSourceKind && run.source.kind === 'text' ? (run.source.text || '') : null;
            if (hasSourceKind) x = run.extracted = groundExtraction(x, documentText, vendors);
            const current = evaluate(x, store.context(), { ...store.settings(), ...(hasSourceKind ? { documentText } : {}), fallbackReader: !!x._fallback });
            run.checks = current.checks; run.decision = current.decision; run.matched = current.matched;
          } catch (error) {
            run.checks = [{ stage: 'validate', id: 'engine', label: 'Checks could run', outcome: 'review', detail: 'The checking step failed during the commit-time safety check; a person must review this invoice.' }];
            run.decision = { status: 'needs_review', headline: 'Needs a person: the checks could not run', reasons: [run.checks[0].detail], notes: [], actions: ['Open the document and review it manually.'], vendor_message: null };
          }
        }
        const m = run.matched || {};
      const duplicateOf = x.duplicate_of || null;
        const actionable = duplicateOf ? 0 : 1;
        db.prepare(`INSERT INTO runs (id, created_at, source_name, vendor_id, vendor_name, invoice_number, invoice_number_norm, invoice_date, total, currency, po, decision, headline, duration_ms, result_json, trace_json, revision_of, duplicate_of, actionable, source_sha256)
                    VALUES (@id, @created_at, @source_name, @vendor_id, @vendor_name, @invoice_number, @invoice_number_norm, @invoice_date, @total, @currency, @po, @decision, @headline, @duration_ms, @result_json, @trace_json, @revision_of, @duplicate_of, @actionable, @source_sha256)`).run({
        id: run.id, created_at: run.created_at, source_name: run.source_name, vendor_id: m.vendor_id || null, vendor_name: m.vendor_name || x.vendor_name || null,
        invoice_number: x.invoice_number || null, invoice_number_norm: x.invoice_number ? normInvoiceNo(x.invoice_number) : null, invoice_date: x.invoice_date || null,
        total: x.total ?? null, currency: x.currency || null, po: m.po || null, decision: run.decision.status, headline: run.decision.headline, duration_ms: run.duration_ms,
        result_json: JSON.stringify({ extracted: x, checks: run.checks, decision: run.decision, matched: m, explanation: run.explanation, source: run.source }), trace_json: JSON.stringify(run.trace),
        revision_of: x.revision_of || null, duplicate_of: duplicateOf, actionable, source_sha256: run.source_sha256 || null,
      });
        if ((run.checks || []).some((c) => c.id === 'po' && /(closed PO|belongs to a different vendor|does not exist)/i.test(c.detail || ''))) db.prepare('UPDATE runs SET procurement_required = 1 WHERE id = ?').run(run.id);
        if (x.revision_of && !duplicateOf) db.prepare('UPDATE runs SET superseded_by = ?, actionable = 0 WHERE id = ?').run(run.id, x.revision_of);
      });
      run.revision_of = x.revision_of || null; run.duplicate_of = x.duplicate_of || null;
      return run.id;
    },
    list(limit = 100) {
      return db.prepare('SELECT id, created_at, source_name, vendor_name, invoice_number, invoice_date, total, currency, po, decision, headline, duration_ms, result_json, override_json, revision_of, superseded_by, duplicate_of, actionable FROM runs ORDER BY created_at DESC, rowid DESC LIMIT ?').all(limit)
        .map((r) => {
          let result = {}; try { result = JSON.parse(r.result_json || '{}'); } catch { /* keep list rows available if a legacy result is malformed */ }
          const override = r.override_json ? (() => { try { return JSON.parse(r.override_json); } catch { return null; } })() : null;
          const duplicateReason = result.checks?.find((check) => (check.id === 'duplicate' && (check.label === 'Unchanged invoice resend' || ['reject', 'review'].includes(check.outcome))) || (check.id === 'revision_selection' && check.outcome === 'review'))?.detail;
          return { ...r, decision: override?.to || r.decision, reason: override?.note || duplicateReason || result.decision?.reasons?.[0] || result.decision?.headline || r.headline || 'Decision recorded.', overridden: !!override, result_json: undefined, override_json: undefined, actionable: !!r.actionable };
        });
    },
    get(id) {
      const r = db.prepare('SELECT * FROM runs WHERE id = ?').get(id);
      if (!r) return null;
      const procurementHistory = db.prepare('SELECT at, original_po_reference, authorized_replacement_po, note, reviewer, outcome FROM procurement_rechecks WHERE run_id = ? ORDER BY id').all(r.id);
      const result = JSON.parse(r.result_json);
      const matched = { ...(result.matched || {}) };
      let override = null; try { override = r.override_json ? JSON.parse(r.override_json) : null; } catch { /* malformed legacy override does not hide run details */ }
      matched.vendor_bank_last4 = vendors.find((v) => v.id === matched.vendor_id)?.bank_last4 || null;
      matched.po_vendor_id = purchaseOrders.find((po) => po.po === matched.po)?.vendor_id || null;
      if (!matched.po_status && matched.po) matched.po_status = purchaseOrders.find((po) => po.po === matched.po)?.status || null;
      const approvalEligibility = manualApprovalEligibility(result.checks, { verification: override?.verification, ...(override?.review_evidence || {}) }, { requiresRecheck: !!r.procurement_required, recheckReady: !!r.recheck_ready });
      return { id: r.id, created_at: r.created_at, source_name: r.source_name, duration_ms: r.duration_ms, decision_status: override?.to || r.decision, revision_of: r.revision_of || null, superseded_by: r.superseded_by || null, duplicate_of: r.duplicate_of || null, actionable: !!r.actionable,
        ...result, matched, procurement: { ...result.procurement, original_po_reference: result.extracted?.po_reference || null, authorized_po: r.authorized_po || null, required: !!r.procurement_required, recheck_ready: !!r.recheck_ready, history: procurementHistory },
        trace: JSON.parse(r.trace_json), override, approval_eligibility: approvalEligibility,
        settlement_audit: db.prepare('SELECT at, actor_id, actor_type, reviewer_label, action, outcome, invoice_number, vendor_id, po, reason FROM settlement_audit WHERE run_id = ? ORDER BY id').all(r.id) };
    },
    // A human reviewer settles a waiting invoice. Every settlement attempt is retained separately;
    // a blocked attempt is committed to the audit table without changing the invoice or PO effect.
    override(id, status, note, reviewer = 'AP reviewer', verification = null, actor = {}, reviewEvidence = {}) {
      const actorId = actor.actor_id ? String(actor.actor_id).slice(0, 120) : null;
      const actorType = String(actor.actor_type || (actorId ? 'authenticated_actor' : 'unattributed')).slice(0, 40);
      const reviewerLabel = String(reviewer || 'AP reviewer').slice(0, 60);
      const result = tx(() => {
        const r = db.prepare('SELECT * FROM runs WHERE id = ?').get(id);
        if (!r) return null;
        const persisted = JSON.parse(r.result_json);
        const recordedOverride = (() => { try { return r.override_json ? JSON.parse(r.override_json) : null; } catch { return null; } })();
        const persistedFinalStatus = effectiveStatus({ decision: r.decision, override: recordedOverride });
        const priorChain = invoiceChain(store.context().history, r.vendor_id, r.invoice_number_norm);
        const priorApproval = classifyChain(priorChain, null, id).approved_version;
        const initialX = persisted.extracted || {};
        const originalPo = r.authorized_po || initialX.po_reference || r.po || null;
        const at = new Date().toISOString();
        const audit = (outcome, reason, po = originalPo, vendorId = r.vendor_id) => {
          const info = db.prepare(`INSERT INTO settlement_audit
            (run_id, at, actor_id, actor_type, reviewer_label, action, outcome, invoice_number, vendor_id, po, reason)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, at, actorId, actorType, reviewerLabel, String(status || 'unknown').slice(0, 20), outcome,
              r.invoice_number || initialX.invoice_number || null, vendorId || null, po || null, String(reason).slice(0, 1000));
          return { blocked: reason, audit_id: info.lastInsertRowid };
        };
        const block = (reason, po, vendorId) => audit('blocked', reason, po, vendorId);
        if (!['approved', 'rejected'].includes(status)) return block('status must be approved or rejected');
        if (status === 'approved' && persistedFinalStatus === 'approved') return block('Only runs waiting for a person can be settled; this invoice is already approved.');
        if (status === 'approved' && priorApproval) return block(`Already approved (invoice already approved): an approved version exists in case ${priorApproval.run_id}; this invoice version${r.superseded_by ? ` was superseded by ${r.superseded_by} and` : ''} cannot consume PO balance again.`, r.po, r.vendor_id);
        if (r.superseded_by) {
          const newer = db.prepare('SELECT decision, override_json FROM runs WHERE id = ?').get(r.superseded_by);
          let newerOverride = null; try { newerOverride = newer?.override_json ? JSON.parse(newer.override_json) : null; } catch { /* old audit may be malformed */ }
          const state = (newerOverride?.to || newer?.decision) === 'approved' ? ' and that newer version is already approved' : '';
          return block(`This invoice version was superseded by ${r.superseded_by}${state}; reviewers cannot settle it separately.`);
        }
        if (!r.actionable) return block('This resend is non-actionable and cannot be settled.');
        if (!['needs_review', 'needs_info'].includes(persistedFinalStatus)) return block(`Only runs waiting for a person can be settled (this one is ${persistedFinalStatus}).`);

        let recordedVerification = null;
        if (verification != null) {
          const allowedOutcomes = ['confirmed', 'unable_to_verify', 'disputed'];
          const allowedSources = ['vendor_master', 'trusted_contact_on_file', 'procurement_approved_source'];
          const allowedMethods = ['phone_call_to_verified_number_on_file', 'secure_vendor_channel', 'in_person'];
          const outcome = String(verification.outcome || '');
          const contactSource = String(verification.contact_source || '');
          const method = String(verification.method || '');
          const verificationNote = String(verification.note || '').trim().slice(0, 240);
          if (!allowedOutcomes.includes(outcome)) return block('Choose a verification outcome: confirmed, unable to verify, or disputed.');
          if (outcome === 'confirmed' && (!allowedSources.includes(contactSource) || !allowedMethods.includes(method) || !usefulEvidence(verificationNote, 3))) {
            return block('Confirmed verification requires a trusted contact source, method, and short note or reference.');
          }
          if (verificationNote && (/(?:\bIBAN\b|\b(?:account|routing)\s*(?:number|no\.?|#)\b)/i.test(verificationNote) || /\d(?:[\s().-]*\d){7,}/.test(verificationNote))) {
            return block('Do not enter phone numbers or full bank details in the verification note.');
          }
          recordedVerification = { outcome, contact_source: allowedSources.includes(contactSource) ? contactSource : null, method: allowedMethods.includes(method) ? method : null, note: verificationNote };
        }

        let poBalanceEffect = null, approvalReason = 'All current checks passed, including vendor and PO ownership.';
        let recordedReviewEvidence = {};
        if (status === 'approved') {
          reload();
          const current = store.get(id), originalX = current.extracted || {};
          const candidate = r.authorized_po ? { ...originalX, po_reference: r.authorized_po } : originalX;
          const ctx = store.context(); ctx.history = ctx.history.filter((h) => h.run_id !== id);
          const preliminary = evaluate(candidate, ctx, store.settings());
          const preliminaryVendorId = preliminary.matched?.vendor_id || null;
          const preliminaryPo = preliminary.matched?.po && purchaseOrders.find((p) => p.po === preliminary.matched.po);
          if (!preliminaryVendorId) return block('The invoice vendor could not be resolved to a registered vendor. Procurement must confirm a PO belonging to this vendor.', preliminaryPo?.po, preliminaryVendorId);
          if (!preliminary.matched?.po || !preliminaryPo) return block('The invoice PO could not be resolved in the current purchase-order records. Procurement must confirm a PO belonging to this vendor.', preliminary.matched?.po, preliminaryVendorId);
          if (preliminaryPo.vendor_id !== preliminaryVendorId) return block(`PO ${preliminaryPo.po} belongs to vendor ${preliminaryPo.vendor_id}, but the invoice vendor resolved to ${preliminaryVendorId}. Procurement must confirm a PO belonging to this vendor.`, preliminaryPo.po, preliminaryVendorId);
          if (candidate.total != null && Number(candidate.total) <= 0) return block('A zero or negative invoice cannot be approved through settlement; use a separate credit-note workflow.', preliminaryPo.po, preliminaryVendorId);
          if (!/^[A-Z]{3}$/.test(String(candidate.currency || ''))) return block('Confirm a valid invoice currency before approving this run.', preliminaryPo.po, preliminaryVendorId);
          if (preliminaryPo.status === 'closed') return block(`Closed PO ${preliminaryPo.po} cannot be settled as approved. Procurement must authorize a replacement PO first.`, preliminaryPo.po, preliminaryVendorId);
          if (preliminaryPo.currency && preliminaryPo.currency !== candidate.currency) return block(`Invoice currency ${candidate.currency} does not match PO currency ${preliminaryPo.currency}.`, preliminaryPo.po, preliminaryVendorId);
          const sourceText = current.source?.kind === 'text' ? (current.source.text || '') : null;
          if (!sourceText) return block('The original document text evidence is unavailable. Upload a readable invoice showing the registered vendor, payable amount, and currency before approval.', preliminaryPo.po, preliminaryVendorId);
          const groundedOriginal = groundExtraction(originalX, sourceText, vendors);
          const x = r.authorized_po ? { ...groundedOriginal, po_reference: r.authorized_po } : groundedOriginal;
          const currentEval = evaluate(x, ctx, { ...store.settings(), documentText: sourceText });
          const billingEvidence = currentEval.checks.find((c) => c.id === 'billing_evidence' && c.outcome !== 'ok');
          if (billingEvidence) return block(billingEvidence.detail, preliminaryPo.po, preliminaryVendorId);
          const vendorId = currentEval.matched?.vendor_id || null;
          const po = currentEval.matched?.po && purchaseOrders.find((p) => p.po === currentEval.matched.po);
          if (!vendorId) return block('The invoice vendor could not be resolved to a registered vendor. Procurement must confirm a PO belonging to this vendor.', po?.po, vendorId);
          if (!currentEval.matched?.po || !po) return block('The invoice PO could not be resolved in the current purchase-order records. Procurement must confirm a PO belonging to this vendor.', currentEval.matched?.po, vendorId);
          if (po.vendor_id !== vendorId) return block(`PO ${po.po} belongs to vendor ${po.vendor_id}, but the invoice vendor resolved to ${vendorId}. Procurement must confirm a PO belonging to this vendor.`, po.po, vendorId);
          if (Number(x.total) <= 0) return block('A zero or negative invoice cannot be approved through settlement; use a separate credit-note workflow.', po.po, vendorId);
          if (!/^[A-Z]{3}$/.test(String(x.currency || ''))) return block('Confirm a valid invoice currency before approving this run.', po.po, vendorId);
          if (po.status === 'closed') return block(`Closed PO ${po.po} cannot be settled as approved. Procurement must authorize a replacement PO first.`, po.po, vendorId);
          if (po.currency && po.currency !== x.currency) return block(`Invoice currency ${x.currency} does not match PO currency ${po.currency}.`, po.po, vendorId);
          const currentEvidence = { verification: recordedVerification };
          const safeReviewEvidence = {
            duplicate_review: reviewEvidence?.duplicate_review && {
              outcome: String(reviewEvidence.duplicate_review.outcome || ''),
              reference: String(reviewEvidence.duplicate_review.reference || '').trim().slice(0, 240),
            },
            document_comparison: reviewEvidence?.document_comparison && {
              outcome: String(reviewEvidence.document_comparison.outcome || ''),
              reference: String(reviewEvidence.document_comparison.reference || '').trim().slice(0, 240),
            },
          };
          recordedReviewEvidence = safeReviewEvidence;
          Object.assign(currentEvidence, safeReviewEvidence);
          const persistedNeedsRecheck = manualApprovalEligibility(persisted.checks, {}).requires_recheck || !!r.procurement_required || !!r.authorized_po;
          const eligibility = manualApprovalEligibility(currentEval.checks, currentEvidence, { requiresRecheck: persistedNeedsRecheck, recheckReady: !!r.recheck_ready });
          if (!eligibility.eligible) {
            const details = eligibility.unresolved.map((item) => `${item.label}: ${item.resolution}`).join(' ');
            return block(`Approval is blocked by unresolved invoice checks. ${details}`, po.po, vendorId);
          }
          const effectiveChain = invoiceChain(store.context().history, vendorId, r.invoice_number_norm);
          const duplicate = classifyChain(effectiveChain, null, id).approved_version;
          if (duplicate) return block(`Already approved in case ${duplicate.run_id}; this copy cannot consume the PO balance again.`, po.po, vendorId);
          const before = Number(currentEval.matched?.po_remaining_before);
          if (Number.isFinite(before)) poBalanceEffect = { po: po.po, currency: po.currency, invoice_amount: Number(x.total), remaining_before: before, remaining_after: Math.round((before - Number(x.total)) * 100) / 100 };
          approvalReason = 'Current invoice checks passed or were resolved with specific reviewer-reported evidence.';
        } else approvalReason = String(note || 'Reviewer rejected the invoice.').trim().slice(0, 1000);

        db.prepare('UPDATE runs SET decision = ?, override_json = ? WHERE id = ?').run(status, JSON.stringify({ from: r.decision, to: status, note: note || '', reviewer: reviewerLabel, at, actor_id: actorId, actor_type: actorType, verification: recordedVerification, review_evidence: recordedReviewEvidence, po_balance_effect: poBalanceEffect }), id);
        audit('settled', approvalReason, poBalanceEffect?.po || originalPo, r.vendor_id);
        return store.get(id);
      });
      if (result?.blocked) throw new Error(result.blocked);
      return result;
    },
    recheck(id, { replacementPo = '', note = '', reviewer = 'AP reviewer' } = {}) {
      return tx(() => {
        reload();
        const r = db.prepare('SELECT * FROM runs WHERE id = ?').get(id);
        if (!r) return null;
        if (r.superseded_by || !r.actionable) throw new Error('This invoice version is no longer active and cannot be rechecked.');
        const persistedOverride = (() => { try { return r.override_json ? JSON.parse(r.override_json) : null; } catch { return null; } })();
        const persistedFinalStatus = effectiveStatus({ decision: r.decision, override: persistedOverride });
        if (persistedFinalStatus !== 'needs_review') throw new Error('Only an invoice waiting for review can be rechecked.');
        const approvedInChain = classifyChain(invoiceChain(store.context().history, r.vendor_id, r.invoice_number_norm), null, id).approved_version;
        if (approvedInChain) throw new Error(`Already approved in case ${approvedInChain.run_id}; recheck cannot create a second payable version.`);
        const prior = JSON.parse(r.result_json);
        let originalX = prior.extracted || {};
        const originalDecisionSnapshot = { status: prior.decision?.status || r.decision, headline: prior.decision?.headline || r.headline, reasons: prior.decision?.reasons || [] };
        const readingFailure = (prior.checks || []).some((check) => check.id === 'extract' && /Automatic reading failed/i.test(check.detail || ''));
        const sourceText = prior.source?.kind === 'text' ? (prior.source.text || '') : null;
        if (readingFailure && sourceText) {
          // Retry the stored text through the deterministic reader; keep the first failure in
          // decision_history so the recheck never erases the original audit result.
          originalX = require('./offline').extractText(sourceText);
        }
        const originalPo = originalX.po_reference || null;
        let authorizedPo = r.authorized_po || null;
        const requestedPo = String(replacementPo || '').trim();
        if (requestedPo) {
          if (!String(note || '').trim()) throw new Error('Record procurement’s authorization in the note before using a replacement PO.');
          const candidate = purchaseOrders.find((p) => p.po.toUpperCase() === requestedPo.toUpperCase());
          if (!candidate) throw new Error(`Replacement PO ${requestedPo} was not found. Enter the exact PO authorized by procurement.`);
          if (candidate.status === 'closed') throw new Error(`Replacement PO ${candidate.po} is closed. Procurement must reopen it before rechecking.`);
          if (candidate.vendor_id !== r.vendor_id) throw new Error(`Replacement PO ${candidate.po} belongs to a different vendor.`);
          authorizedPo = candidate.po;
        }
        const groundedOriginal = groundExtraction(originalX, sourceText, vendors);
        const x = authorizedPo ? { ...groundedOriginal, po_reference: authorizedPo } : groundedOriginal;
        const ctx = store.context(); ctx.history = ctx.history.filter((h) => h.run_id !== id);
        const ev = evaluate(x, ctx, { ...store.settings(), documentText: sourceText, fallbackReader: !!x._fallback });
        const ready = manualApprovalEligibility(ev.checks).ready_for_review;
        const decision = ready ? { ...ev.decision, status: 'needs_review', headline: 'Procurement recheck passed: ready for reviewer approval', actions: ['All current checks pass. A reviewer may approve this invoice.'] } : ev.decision;
        const at = new Date().toISOString();
        const decisionHistory = [...(Array.isArray(prior.decision_history) ? prior.decision_history : []), { event: 'before_recheck', at, reviewer, decision: originalDecisionSnapshot }];
        db.prepare('UPDATE runs SET decision = ?, headline = ?, vendor_id = ?, vendor_name = ?, invoice_number = ?, invoice_number_norm = ?, invoice_date = ?, total = ?, currency = ?, po = ?, result_json = ?, authorized_po = ?, recheck_ready = ?, procurement_required = 1 WHERE id = ?').run(
          decision.status, decision.headline, ev.matched.vendor_id || null, ev.matched.vendor_name || originalX.vendor_name || null,
          originalX.invoice_number || null, originalX.invoice_number ? normInvoiceNo(originalX.invoice_number) : null,
          originalX.invoice_date || null, originalX.total ?? null, originalX.currency || null, ev.matched.po || null,
          JSON.stringify({ ...prior, extracted: originalX, checks: ev.checks, decision, matched: ev.matched, decision_history: decisionHistory, procurement: { original_po_reference: originalPo, authorized_po: authorizedPo, recheck_ready: ready } }),
          authorizedPo, ready ? 1 : 0, id);
        db.prepare('INSERT INTO procurement_rechecks (run_id, at, original_po_reference, authorized_replacement_po, note, reviewer, outcome, checks_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
          id, at, originalPo, authorizedPo && authorizedPo !== originalPo ? authorizedPo : null, String(note || '').slice(0, 500), String(reviewer || 'AP reviewer').slice(0, 60), ready ? 'ready' : decision.status, JSON.stringify(ev.checks));
        return store.get(id);
      });
    },
    stats() {
      const by = {};
      const rows = db.prepare('SELECT decision, total, duration_ms, override_json FROM runs').all();
      for (const row of rows) {
        let override = null; try { override = row.override_json ? JSON.parse(row.override_json) : null; } catch { /* use stored decision for malformed historical data */ }
        const status = effectiveStatus({ decision: row.decision, override });
        by[status] ||= { n: 0, value: 0 }; by[status].n += 1; by[status].value += Number(row.total || 0);
      }
      const consumed = store.context().consumed;
      const po = purchaseOrders.map((p) => ({ po: p.po, amount: p.amount, currency: p.currency, status: p.status, billed: consumed[p.po] || 0, remaining: p.amount - (consumed[p.po] || 0) }));
      const avg = rows.length ? rows.reduce((sum, row) => sum + Number(row.duration_ms || 0), 0) / rows.length : 0;
      return { total_runs: rows.length, avg_ms: Math.round(avg), by_decision: by, purchase_orders: po };
    },
    reset() { db.prepare('DELETE FROM runs').run(); db.prepare('DELETE FROM run_files').run(); },
    close() { db.close(); },

    // ---- decision settings (tolerance and review band) that can be changed and then replayed against past invoices ----
    settings() { let o = {}; try { o = JSON.parse(metaGet('settings') || '{}'); } catch { /* ignore */ } return { ...DEFAULT_CONFIG, ...o }; },
    setSettings(p = {}) {
      const cur = store.settings(), n = { ...cur };
      const num = (v, lo, hi, name) => { const x = Number(v); if (!Number.isFinite(x) || x < lo || x > hi) throw bad(`${name} must be a number from ${lo} to ${hi}.`); return x; };
      if (p.toleranceAutoPct != null) n.toleranceAutoPct = num(p.toleranceAutoPct, 0, 10, 'Tolerance');
      if (p.reviewBandPct != null) n.reviewBandPct = num(p.reviewBandPct, 0, 50, 'Review band');
      if (n.reviewBandPct < n.toleranceAutoPct) throw bad('The review band cannot be smaller than the tolerance.');
      const d = [];
      if (n.toleranceAutoPct !== cur.toleranceAutoPct) d.push(`auto-accept tolerance ${cur.toleranceAutoPct}% changed to ${n.toleranceAutoPct}%`);
      if (n.reviewBandPct !== cur.reviewBandPct) d.push(`review band ${cur.reviewBandPct}% changed to ${n.reviewBandPct}%`);
      if (d.length) { metaSet('settings', JSON.stringify({ toleranceAutoPct: n.toleranceAutoPct, reviewBandPct: n.reviewBandPct })); log(`Rules: ${d.join('; ')}`); }
      return n;
    },

    // ---- rules the agent learned from a person's decision ("teach the agent") ----
    rules() { return db.prepare('SELECT json FROM learned_rules WHERE active = 1 ORDER BY rowid').all().map((r) => JSON.parse(r.json)); },
    addRule(rule) {
      const r = { ...rule, id: 'rule_' + Math.random().toString(16).slice(2, 8), at: new Date().toISOString() };
      tx(() => { db.prepare('INSERT INTO learned_rules (id, json, active) VALUES (?, ?, 1)').run(r.id, JSON.stringify(r)); log(`Learned rule ${r.id}: ${r.summary}${r.note ? ` (note: ${r.note})` : ''}`); });
      return r;
    },
    removeRule(id) {
      const row = db.prepare('SELECT json FROM learned_rules WHERE id = ? AND active = 1').get(id); if (!row) return false;
      tx(() => { db.prepare('UPDATE learned_rules SET active = 0 WHERE id = ?').run(id); log(`Learned rule ${id} removed: ${JSON.parse(row.json).summary}`); }); return true;
    },

    // ---- evidence: the original document is kept with the run ----
    saveFile(runId, file) { db.prepare('INSERT OR REPLACE INTO run_files (run_id, name, mime, data) VALUES (?, ?, ?, ?)').run(runId, String(file.name || ''), String(file.mimetype || ''), file.buffer); },
    getFile(runId) { const r = db.prepare('SELECT name, mime, data FROM run_files WHERE run_id = ?').get(runId); return r ? { name: r.name, mime: r.mime, data: Buffer.from(r.data) } : null; },

    // ---- past runs, oldest first, for replay ----
    replayRuns() {
      return db.prepare('SELECT id, created_at, source_name, result_json, override_json, revision_of, superseded_by, duplicate_of, actionable FROM runs ORDER BY created_at ASC, rowid ASC').all().map((r) => {
        const j = JSON.parse(r.result_json);
        return { id: r.id, source_name: r.source_name, extracted: j.extracted || {}, source: j.source || {}, checks: j.checks || [], engine_status: j.decision.status, override: r.override_json ? JSON.parse(r.override_json) : null,
          revision_of: r.revision_of || null, superseded_by: r.superseded_by || null, duplicate_of: r.duplicate_of || null, actionable: r.actionable !== 0 };
      });
    },

    // ---- measured numbers for the business panel (nothing estimated) ----
    business() {
      const rows = db.prepare('SELECT created_at, total, currency, override_json, result_json, trace_json FROM runs').all();
      const n = rows.length, out = { runs: n, approved_auto: 0, rejected_auto: 0, escalated: 0, settled_by_person: 0, held_value: {}, rejected_value: {}, overbilling_flagged: {}, compute_ms: [], settle_minutes: [] };
      const add = (o, cur, v) => { if (v) { const key = cur || 'Currency unconfirmed'; o[key] = Math.round(((o[key] || 0) + v) * 100) / 100; } };
      for (const r of rows) {
        const j = JSON.parse(r.result_json), st = j.decision.status, ov = r.override_json ? JSON.parse(r.override_json) : null;
        const finalStatus = effectiveStatus({ decision: st, override: ov });
        if (finalStatus === 'approved') out.approved_auto++; else if (finalStatus === 'rejected') out.rejected_auto++; else out.escalated++;
        if (ov) { out.settled_by_person++; out.settle_minutes.push((new Date(ov.at) - new Date(r.created_at)) / 60000); }
        if (finalStatus === 'needs_review' || finalStatus === 'needs_info') add(out.held_value, r.currency, r.total);
        if (finalStatus === 'rejected') add(out.rejected_value, r.currency, r.total);
        for (const c of j.checks || []) if (c.id === 'amount' && c.outcome === 'review' && c.variance > 0) add(out.overbilling_flagged, r.currency, c.variance);
        out.compute_ms.push(JSON.parse(r.trace_json).reduce((t, e) => t + (typeof e.ms === 'number' ? e.ms : 0), 0));
      }
      const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
      const pct = (k) => (n ? Math.round((k / n) * 1000) / 10 : null);
      return { runs: n, no_human_pct: pct(out.approved_auto + out.rejected_auto), auto_approved_pct: pct(out.approved_auto), escalation_pct: pct(out.escalated), settled_by_person: out.settled_by_person,
        avg_compute_ms: avg(out.compute_ms) == null ? null : Math.round(avg(out.compute_ms)), avg_settle_minutes: avg(out.settle_minutes) == null ? null : Math.round(avg(out.settle_minutes) * 10) / 10,
        held_value: out.held_value, rejected_value: out.rejected_value, overbilling_flagged: out.overbilling_flagged };
    },
    dataSource() { const r = db.prepare("SELECT v FROM meta WHERE k = 'data_source'").get(); return r?.v || 'demo'; },
    setDataSource(value) { metaSet('data_source', value === 'configured' ? 'configured' : 'demo'); },
    exportRows() {
      return db.prepare('SELECT id, created_at, source_name, vendor_name, invoice_number, invoice_date, currency, total, po, decision, headline, override_json, result_json FROM runs ORDER BY created_at DESC').all().map((r) => {
        const ov = r.override_json ? JSON.parse(r.override_json) : null;
        return { run_id: r.id, received: r.created_at, source: r.source_name, vendor: r.vendor_name, invoice_number: r.invoice_number, invoice_date: r.invoice_date, currency: r.currency, total: r.total, po: r.po,
          engine_decision: JSON.parse(r.result_json).decision.status, final_decision: effectiveStatus({ decision: r.decision, override: ov }), settled_by: ov ? ov.reviewer : '', reviewer_note: ov ? ov.note : '', headline: r.headline };
      });
    },
    saveVendor(v) {
      const c = cleanVendor(v);
      tx(() => { if (putVendor(c) === 'added') log(`Vendor added: ${c.name} (${c.id}), ${c.approved ? 'approved' : 'not approved'}`); });
      reload(); return c;
    },
    savePO(p) {
      const c = cleanPO(p);
      tx(() => { if (putPO(c) === 'added') log(`PO added: ${c.po} for ${c.vendor_id}, ${c.currency} ${c.amount}`); });
      reload(); return c;
    },
    // A vendor or PO that already has invoices on record is not deleted: old runs and the duplicate check still point at it.
    deleteVendor(id) {
      const v = vendors.find((x) => x.id === id); if (!v) return;
      if (purchaseOrders.some((p) => p.vendor_id === id)) throw bad('This vendor still has purchase orders. Delete those first.');
      if (db.prepare('SELECT COUNT(*) AS n FROM runs WHERE vendor_id = ?').get(id).n) throw bad('This vendor has invoices on record. Deactivate it instead of deleting it.');
      tx(() => { db.prepare('DELETE FROM vendors WHERE id = ?').run(id); log(`Vendor deleted: ${v.name} (${id})`); }); reload();
    },
    deletePO(po) {
      if (!purchaseOrders.some((x) => x.po === po)) return;
      if (db.prepare('SELECT COUNT(*) AS n FROM runs WHERE po = ?').get(po).n) throw bad('This PO has invoices on record, so it cannot be deleted. Clear the history first if this is test data.');
      tx(() => { db.prepare('DELETE FROM purchase_orders WHERE po = ?').run(po); log(`PO deleted: ${po}`); }); reload();
    },
    // Bulk load: { vendors: [...], purchase_orders: [...] }. Every row is checked first, then written in one transaction: all or nothing.
    importData(d = {}) {
      const vs = Array.isArray(d.vendors) ? d.vendors : [], ps = Array.isArray(d.purchase_orders) ? d.purchase_orders : [];
      if (!vs.length && !ps.length) throw bad('The file has no vendors or purchase_orders.');
      if (vs.length + ps.length > 500) throw bad('Too many rows (500 max).');
      const cleanV = vs.map(cleanVendor); const ids = [...new Set([...vendors.map((v) => v.id), ...cleanV.map((v) => v.id)])];
      const cleanP = ps.map((p) => cleanPO(p, ids));
      const n = { added: 0, changed: 0 };
      tx(() => {
        for (const v of cleanV) { const r = putVendor(v); if (r === 'added') n.added++; if (r === 'changed') n.changed++; }
        for (const p of cleanP) { const r = putPO(p); if (r === 'added') n.added++; if (r === 'changed') n.changed++; }
        log(`Imported ${cleanV.length} vendors and ${cleanP.length} POs (${n.added} new, ${n.changed} changed)`);
      });
      reload(); return { vendors: cleanV.length, purchase_orders: cleanP.length };
    },
    // A validated file import replaces the active master as one transaction. Run history and approved
    // consumption are left untouched; omitted identifiers disappear from the active reference list.
    replaceMasterData(d = {}) {
      const vs = Array.isArray(d.vendors) ? d.vendors : [], ps = Array.isArray(d.purchase_orders) ? d.purchase_orders : [];
      if (!vs.length || !ps.length) throw bad('Both vendor and purchase-order files must contain at least one row.');
      const cleanV = vs.map(cleanVendor), ids = cleanV.map((v) => v.id);
      if (new Set(ids).size !== ids.length) throw bad('Vendor file contains duplicate IDs.');
      const cleanP = ps.map((p) => cleanPO(p, ids));
      if (new Set(cleanP.map((p) => p.po)).size !== cleanP.length) throw bad('Purchase-order file contains duplicate PO numbers.');
      tx(() => {
        db.prepare('DELETE FROM purchase_orders').run(); db.prepare('DELETE FROM vendors').run();
        if (db.isTurso) db.batch([
          ...cleanV.map((v) => ({ sql: 'INSERT INTO vendors (id, json) VALUES (?, ?)', args: [v.id, JSON.stringify(v)] })),
          ...cleanP.map((p) => ({ sql: 'INSERT INTO purchase_orders (po, json) VALUES (?, ?)', args: [p.po, JSON.stringify(p)] })),
        ]);
        else {
          for (const v of cleanV) db.prepare('INSERT INTO vendors (id, json) VALUES (?, ?)').run(v.id, JSON.stringify(v));
          for (const p of cleanP) db.prepare('INSERT INTO purchase_orders (po, json) VALUES (?, ?)').run(p.po, JSON.stringify(p));
        }
        metaSet('data_source', 'configured');
        log(`Configured master data replaced: ${cleanV.length} vendors and ${cleanP.length} purchase orders. Invoice history and recorded consumption were preserved.`);
      });
      reload(); return { vendors: cleanV.length, purchase_orders: cleanP.length };
    },
    restoreSamples() {
      tx(() => { db.prepare('DELETE FROM vendors').run(); db.prepare('DELETE FROM purchase_orders').run(); seed('vendors', 'id', load('vendors.json')); seed('purchase_orders', 'po', load('purchase_orders.json')); metaSet('seed_version', SEED_VERSION); log('Restored the original demo vendors and purchase orders'); });
      reload();
    },
    changes(limit = 15) { return db.prepare('SELECT at, detail FROM master_log ORDER BY id DESC LIMIT ?').all(limit); },
    close() { db.close(); },
  };
  return store;
  } catch (error) {
    try { db.close(); } catch { /* retain the schema or permission error */ }
    if (db.isTurso) throw describeTursoInitializationError(error);
    throw error;
  }
}

module.exports = { openStore, DB_DRIVER, describeTursoInitializationError };
