// Runs one invoice through every stage and reports each stage as it happens (for the live run view).
// Events sent to the frontend are sanitized (allowlisted fields, no stack traces or internal paths).
const crypto = require('crypto');
const { evaluate, money, scanInjection } = require('./rules');
const extractLib = require('./extract');
const { groundExtraction } = require('./document-grounding');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const GROUPS = [
  ['validate', 'Check required fields and arithmetic'],
  ['vendor', 'Check the vendor and bank details'],
  ['duplicates', 'Look for duplicates'],
  ['po_match', 'Find the purchase order'],
  ['amounts', 'Compare the amount with the PO'],
];

const STAGE_LOGIC = {
  ingest: 'Validates file type and size (15 MB max) and detects whether the file has a text layer or needs vision.',
  extract: 'Extracts structured invoice fields via schema-validated AI (or deterministic offline rules) without guessing missing values.',
  validate: 'Checks mandatory fields, overall and per-field confidence (total, bank digits, PO number), instruction-like text hidden in the document, date order, and subtotal + tax = total.',
  vendor: 'Fuzzy-matches the vendor name against the approved Vendor Master and compares the bank account last 4 digits with the file.',
  duplicates: 'Normalizes invoice numbers (strips prefixes and punctuation) to block re-sends, and flags same-vendor + same-amount bills within the near-duplicate window.',
  po_match: 'Resolves an explicit PO reference, or infers an open PO from amount proximity (60%) plus description overlap (40%).',
  amounts: 'Compares the total with the remaining unbilled PO balance (so partial instalments work) using three tiers: up to 1% over is accepted, 1-5% goes to review, above 5% is escalated.',
  decision: 'Worst outcome wins across all checks (Rejected > Needs Review > Needs Info > Approved). No AI is involved.',
  explain: 'Writes a plain-English summary constrained to the verified check outcomes.',
  save: 'Persists the audit trail and updates PO consumption so later runs see the new balances.',
};

function sanitizeUserError(err, fallback = 'Processing interrupted while handling this document.') {
  if (!err) return fallback;
  const code = err.code || '';
  if (code === 'SCANNED_PDF' || code === 'UNSUPPORTED' || code === 'MISSING_DEPENDENCY') return String(err.message || fallback).slice(0, 240);
  const msg = String(err.message || '');
  if (/OPENAI_API_KEY|api key|401|authentication/i.test(msg)) return 'AI extraction service credentials are unavailable; switched to fallback handling.';
  if (/timeout|ETIMEDOUT|ECONNRESET|429|rate limit/i.test(msg)) return 'Extraction service timed out or was rate-limited; routed for manual review.';
  if (/Offline mode cannot read arbitrary scanned images/i.test(msg)) return msg;
  const cleaned = msg.replace(/([A-Za-z]:)?(\/[A-Za-z0-9._-]{2,})+/g, '[path]').split('\n')[0].trim();
  return cleaned ? cleaned.slice(0, 200) : fallback;
}

function sanitizeExtractedForEvent(x) {
  if (!x || typeof x !== 'object') return null;
  return {
    vendor_name: x.vendor_name ?? null, invoice_number: x.invoice_number ?? null, invoice_date: x.invoice_date ?? null, due_date: x.due_date ?? null,
    currency: x.currency ?? null, subtotal: x.subtotal ?? null, tax: x.tax ?? null, total: x.total ?? null, po_reference: x.po_reference ?? null,
    bank_account_last4: x.bank_account_last4 ? String(x.bank_account_last4).slice(-4) : null, description: x.description ?? null, notes: x.notes ?? null,
    confidence: typeof x.confidence === 'number' ? x.confidence : null, uncertain_fields: Array.isArray(x.uncertain_fields) ? x.uncertain_fields : [], injection_flags: Array.isArray(x.injection_flags) ? x.injection_flags : [],
    _engine: x._engine || 'offline', _note: x._note ? String(x._note).replace(/[\r\n]+/g, ' ').slice(0, 240) : undefined,
  };
}

const sanitizeCheckDetail = (cs) => (Array.isArray(cs) ? cs.map((c) => ({ stage: c.stage, id: c.id, label: c.label, outcome: c.outcome, detail: c.detail, severity: c.severity || undefined, inferred: c.inferred || undefined, variance: c.variance, escalate: c.escalate || undefined, rule: c.rule || undefined, fraud: c.fraud || undefined, missing: c.missing || undefined })) : cs);

async function processInvoice({ file, store, model = null, revisionOf = null, onEvent = () => {}, config = {}, paceMs = Number(process.env.PACE_MS ?? 300), extractor = extractLib.smartExtract, explainer = extractLib.explain }) {
  const t0 = Date.now();
  const run = { id: 'run_' + crypto.randomBytes(4).toString('hex'), created_at: new Date().toISOString(), source_name: file.name, source_sha256: crypto.createHash('sha256').update(Buffer.from(file.buffer || [])).digest('hex'), trace: [] };
  const emit = (e) => {
    const ev = { run_id: run.id, at: new Date().toISOString(), ...(e.stage && STAGE_LOGIC[e.stage] ? { logic: STAGE_LOGIC[e.stage] } : {}), ...e };
    if (e.status !== 'running') run.trace.push(ev);
    onEvent(ev);
  };
  const stage = async (id, title, fn) => {
    const s0 = Date.now();
    emit({ type: 'stage', stage: id, title, status: 'running' });
    try {
      const out = await fn();
      emit({ type: 'stage', stage: id, title, status: out.status || 'done', summary: out.summary, detail: out.detail, metrics: out.metrics, ms: out.ms ?? Date.now() - s0 });
      return out;
    } catch (e) {
      const safeMsg = sanitizeUserError(e);
      emit({ type: 'stage', stage: id, title, status: 'error', summary: safeMsg, ms: Date.now() - s0 });
      throw Object.assign(new Error(safeMsg), { code: e.code });
    }
  };
  const finish = async (extracted, ev) => {
    run.extracted = extracted; run.checks = ev.checks; run.matched = ev.matched; run.decision = ev.decision;
    run.duration_ms = Date.now() - t0;
    await stage('save', 'Record the decision', async () => {
      store.save(run);
      if (store.saveFile) store.saveFile(run.id, file);
      return { summary: `Saved audit record ${run.id} (${run.checks.length} rule checks evaluated).`, metrics: { run_id: run.id, checks_count: run.checks.length } };
    });
    emit({ type: 'result', status: 'done', decision: run.decision.status, headline: run.decision.headline });
    return run;
  };

  let source, extracted;
  try {
    source = (await stage('ingest', 'Receive the document', async () => {
      const s = await extractLib.readSource({ ...file, visionAvailable: !!model });
      return { summary: s.summary, metrics: { kind: s.kind, size_kb: Math.max(1, Math.round(s.bytes / 1024)), pages: s.pages || 1 }, s };
    })).s;
    run.source = { kind: source.kind, bytes: source.bytes, pages: source.pages || null, pages_read: source.pages_read || null, name: file.name, text: source.kind === 'text' ? String(source.text || '').slice(0, 30000) : null };
  } catch (e) {
    if (e.code === 'MISSING_DEPENDENCY') throw e; // a server setup problem, not a problem with the document
    const msg = sanitizeUserError(e);
    const scanned = e.code === 'SCANNED_PDF';
    const scanLimit = String(e.code || '').startsWith('SCAN_');
    const status = scanned ? 'needs_info' : 'needs_review';
    return finish({}, {
      checks: [{ stage: 'ingest', id: 'readable', label: 'Document is readable', outcome: scanned ? 'info_needed' : 'review', detail: msg }], matched: {},
      decision: { status, headline: scanned ? 'On hold: scanned PDF needs a vision reader' : scanLimit ? 'Needs a person: scanned PDF was not fully read' : 'Needs a person: document could not be read', reasons: [msg], notes: [], actions: [scanned ? 'Ask for a text-based PDF or have a person verify the invoice.' : scanLimit ? 'Split the PDF within the page and size limits, or have a person verify every page before approval.' : 'Open the document and review it manually.'], vendor_message: null },
    });
  }

  try {
    extracted = (await stage('extract', source.kind === 'image' ? 'Read the scanned invoice' : 'Read the invoice', async () => {
      let x = await extractor(model, source);
      if (typeof x.currency === 'string' && !x.currency.trim()) x.currency = null;
      x = groundExtraction(x, source.kind === 'text' ? source.text : null, store.vendors || []);
      const submission = store.prepareSubmission ? store.prepareSubmission(x, revisionOf, run.source_sha256) : {};
      if (submission.revision_of) x.revision_of = submission.revision_of;
      if (submission.duplicate_of) { x.duplicate_of = submission.duplicate_of; x.non_actionable_resend = true; }
      if (submission.revision_changes?.length) x.revision_changes = submission.revision_changes;
      if (submission.revision_resolves_info) x.revision_resolves_info = true;
      if (submission.revision_prior_reason) x.revision_prior_reason = submission.revision_prior_reason;
      if (submission.ambiguous) x._revision_match_ambiguous = submission.candidate_ids || true;
      if (revisionOf) x.revision_of = revisionOf;
      const hay = [source.kind === 'text' ? source.text : '', x.notes, x.description, ...(Array.isArray(x.line_items) ? x.line_items : []).map((l) => l.description)].join('\n');
      x.injection_flags = [...new Set([...scanInjection(hay), ...(x.suspicious_text ? [String(x.suspicious_text).slice(0, 120)] : [])])].slice(0, 3);
      const safeX = sanitizeExtractedForEvent(x);
      const bits = [x.vendor_name || 'vendor unknown', x.invoice_number ? `invoice ${x.invoice_number}` : 'no invoice number', x.total != null ? (x.currency ? money(x.total, x.currency) : `amount ${Number(x.total).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}, currency unconfirmed`) : 'no total'];
      return {
        summary: `${bits.join(' · ')} (confidence ${Math.round((x.confidence ?? 0) * 100)}%, ${x._engine === 'offline' ? 'offline reader' : 'AI reader'}).${safeX._note ? ' ' + safeX._note : ''}`,
        detail: safeX, metrics: { engine: x._engine || 'offline', confidence_pct: Math.round((x.confidence ?? 0) * 100), uncertain_count: (x.uncertain_fields || []).length }, x,
      };
    })).x;
  } catch (e) {
    const safeMsg = sanitizeUserError(e, 'Automatic document reading failed.');
    return finish({}, {
      checks: [{ stage: 'extract', id: 'extract', label: 'Document was read', outcome: 'review', detail: `Automatic reading failed: ${safeMsg}` }], matched: {},
      decision: { status: 'needs_review', headline: 'Needs a person: automatic reading failed', reasons: [`Automatic reading failed: ${safeMsg}`], notes: [], actions: ['Open the document and enter the details manually, or retry.'], vendor_message: null },
    });
  }

  const te = process.hrtime.bigint();
  let ev;
  try { ev = evaluate(extracted, store.context(), { ...config, documentText: source.kind === 'text' ? source.text : null, fallbackReader: !!extracted._fallback }); }
  catch (e) {
    console.error('rules engine failed:', e);
    const detail = 'The checking step failed unexpectedly on this document.';
    return finish(extracted, {
      checks: [{ stage: 'validate', id: 'engine', label: 'Checks could run', outcome: 'review', detail }], matched: {},
      decision: { status: 'needs_review', headline: 'Needs a person: the checks could not run', reasons: [detail], notes: [], actions: ['Open the document and review it manually.'], vendor_message: null },
    });
  }
  const evalMs = Math.max(1, Math.round(Number(process.hrtime.bigint() - te) / 1e6));
  for (const [id, title] of GROUPS) {
    const cs = ev.checks.filter((c) => c.stage === id);
    if (!cs.length) continue;
    emit({ type: 'stage', stage: id, title, status: 'running' });
    if (paceMs) await sleep(paceMs); // deliberate pause so people can follow the live view; not shown as compute time
    const bad = cs.filter((c) => ['review', 'reject', 'info_needed'].includes(c.outcome));
    const infoOnly = !bad.length && cs.some((c) => c.outcome === 'info' && !String(c.detail || '').startsWith('Skipped'));
    emit({
      type: 'stage', stage: id, title,
      status: bad.some((c) => c.outcome === 'reject') ? 'fail' : bad.length ? 'warn' : 'done',
      summary: bad.length ? bad.map((c) => c.detail).join(' ') : infoOnly ? cs.filter((c) => c.outcome === 'info').map((c) => c.detail).join(' ') : cs.map((c) => c.label).join(' · ') + ': all clear.',
      detail: sanitizeCheckDetail(cs),
      metrics: { passed: cs.filter((c) => c.outcome === 'ok').length, notes: cs.filter((c) => c.outcome === 'info').length, flagged: bad.length },
    });
  }

  await stage('decision', 'Decide', async () => {
    if (paceMs) await sleep(paceMs);
    const passed = ev.checks.filter((c) => c.outcome === 'ok').length;
    const flagged = ev.checks.filter((c) => ['review', 'reject', 'info_needed'].includes(c.outcome)).length;
    return {
      status: ev.decision.status === 'approved' ? 'done' : ev.decision.status === 'rejected' ? 'fail' : 'warn',
      summary: `${ev.decision.headline} (${passed} passed, ${flagged} flagged; all ${ev.checks.length} rules evaluated in ${evalMs} ms).`,
      metrics: { status: ev.decision.status, passed, flagged }, ms: evalMs,
    };
  });

  run.explanation = await stage('explain', 'Explain the decision in plain English', async () => {
    const t = await explainer(model, { decision: ev.decision });
    return { summary: t, t };
  }).then((o) => o.t);

  return finish(extracted, ev);
}

module.exports = { processInvoice, sanitizeUserError };
