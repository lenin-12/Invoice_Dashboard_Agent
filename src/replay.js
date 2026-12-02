// Replay: run every past invoice again through the CURRENT rules, settings, master data and learned rules, in the
// original order, and report which decisions would change. Nothing is saved. Because the engine is plain rules, this is exact.
const { evaluate, normInvoiceNo } = require('./rules');
const { groundExtraction } = require('./document-grounding');

function replay(store, overrides = {}) {
  const cfg = { ...store.settings(), ...overrides };
  const ctx = { vendors: store.vendors, purchaseOrders: store.purchaseOrders, rules: store.rules(), history: [], consumed: {} };
  const rows = [];
  for (const r of store.replayRuns()) {
    const sourceText = r.source?.kind === 'text' ? (r.source.text || '') : null;
    const x = groundExtraction(r.extracted || {}, sourceText, store.vendors || []);
    if (!Object.keys(x).length) { rows.push({ id: r.id, source_name: r.source_name, before: r.engine_status, after: r.engine_status, changed: false, skipped: true, reason: 'The document could not be read, so there is nothing to replay.' }); continue; }
    const ev = evaluate(x, ctx, { ...cfg, documentText: sourceText, fallbackReader: !!x._fallback }), after = ev.decision.status, effective = r.override ? r.override.to : after;
    const problem = ev.checks.find((c) => ['reject', 'review', 'info_needed'].includes(c.outcome));
    rows.push({ id: r.id, source_name: r.source_name, vendor: ev.matched.vendor_name || x.vendor_name || null, invoice_number: x.invoice_number || null, total: x.total ?? null, currency: x.currency || null,
      before: r.engine_status, after, changed: r.engine_status !== after, settled_by_person: r.override ? r.override.to : null, reason: problem ? problem.detail : (ev.decision.notes[0] || ev.decision.headline) });
    if (ev.matched.vendor_id && x.invoice_number) ctx.history.push({ run_id: r.id, vendor_id: ev.matched.vendor_id, invoice_number: x.invoice_number, invoice_number_norm: normInvoiceNo(x.invoice_number), invoice_date: x.invoice_date || null, total: x.total ?? null, currency: x.currency ?? null, bank_account_last4: x.bank_account_last4 || null, decision: effective,
      extracted: x, revision_of: r.revision_of || x.revision_of || null, superseded_by: null, duplicate_of: r.duplicate_of || x.duplicate_of || null, actionable: r.duplicate_of ? false : true });
    if (effective === 'approved' && ev.matched.po && r.actionable !== false) ctx.consumed[ev.matched.po] = (ctx.consumed[ev.matched.po] || 0) + (x.total || 0);
  }
  return { settings: { toleranceAutoPct: cfg.toleranceAutoPct, reviewBandPct: cfg.reviewBandPct }, total: rows.length, changed: rows.filter((r) => r.changed).length, rows };
}
module.exports = { replay };
