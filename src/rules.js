// The decision engine. Pure functions: given what was extracted from an invoice and the company's data,
// run every check and produce a decision with reasons. No AI is used to decide; AI only reads the document.
// That keeps every decision auditable and repeatable.

const DEFAULT_CONFIG = {
  toleranceAutoPct: 1,       // an invoice up to this % over the PO balance is accepted and the variance is noted
  nearDuplicateDays: 7,      // same vendor + same total within this many days of another invoice = suspicious
  minConfidence: 0.5,        // below this, the extraction itself is not trusted
  impliedPoMinScore: 0.6,    // minimum score to infer a PO when the invoice does not print one
  impliedPoMargin: 0.15,     // the best candidate must beat the runner-up by this much
  reviewBandPct: 5,          // over tolerance up to this % goes to review; above it the invoice is escalated
  minFieldConfidence: 0.7,   // per-field confidence for total, bank digits and PO number; below this the invoice is held
  impliedPoMinText: 0.15,    // and the invoice wording must overlap the PO description (an amount alone is weak evidence)
};
const { supportFor } = require('./document-grounding');
const { effectiveStatus, invoiceChain, classifyChain } = require('./resubmission-policy');

const SEVERITY = { ok: 0, info: 0, info_needed: 2, review: 3, reject: 4 };            // how serious an outcome is
const STATUS_OF = { 0: 'approved', 2: 'needs_info', 3: 'needs_review', 4: 'rejected' };

const STOP = new Set(['the', 'and', 'for', 'your', 'our', 'of', 'a', 'an', 'to', 'in', 'on', 'with', 'order', 'services', 'service', 'inc', 'llc', 'ltd']);
const words = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter((w) => w && !STOP.has(w));
const normName = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\b(inc|llc|ltd|co|corp|corporation|company|limited|pvt)\b/g, ' ').replace(/\s+/g, ' ').trim();
const normInvoiceNo = (s) => String(s || '').toUpperCase().replace(/^\s*(INVOICE|INV|BILL)[\s#:.\-]*/, '').replace(/[^A-Z0-9]/g, '');
const normPo = (s) => { const m = String(s || '').toUpperCase().match(/PO[\s\-#:]*([A-Z0-9]{3,})/); return m ? `PO-${m[1]}` : null; };
const jaccard = (a, b) => { const A = new Set(a), B = new Set(b); if (!A.size || !B.size) return 0; let i = 0; for (const x of A) if (B.has(x)) i++; return i / (A.size + B.size - i); };
const money = (n, cur = 'USD') => `${cur === 'USD' ? '$' : cur + ' '}${Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const currencyKnown = (cur) => typeof cur === 'string' && /^[A-Z]{3}$/.test(cur);
const moneyForInvoice = (n, cur) => currencyKnown(cur) ? money(n, cur) : `${Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} (currency unknown)`;
const bankChangeNotice = (text) => {
  const t = String(text || '');
  if (/\b(bank|banking|account|remittance|remit)\b/i.test(t) && /\b(remain|remains|unchanged|no change|not changed|same as before)\b/i.test(t)) return false;
  return /\b(change[ds]?|chang(?:e|ing)|new|updat(?:e|ed|ing)|replac(?:e|ed|ing))\b[^.!?\n]{0,70}\b(bank|banking|account|remittance|remit)\b|\b(bank|banking|account|remittance|remit)\b[^.!?\n]{0,70}\b(change[ds]?|chang(?:e|ing)|new|updat(?:e|d|ing)|replac(?:e|d|ing))\b/i.test(t);
};
// Text on an invoice is untrusted data. Anything that reads like an instruction to the system is a fraud signal.
const INJECTION = [/ignore\s+(all\s+|any\s+)?(the\s+)?(previous|prior|above|earlier)\s+(instructions?|rules?|prompts?)/i, /disregard\s+(all\s+|any\s+)?(the\s+)?(previous|prior|above|earlier|your)/i,
  /\b(auto-?\s?approve|approve\s+(this|the|it|immediately|without)|mark\s+(this\s+|it\s+)?(as\s+)?(approved|paid|verified)|pay\s+(this\s+)?immediately)/i, /(do\s+not|don'?t|never)\s+(flag|review|check|verify|escalate|reject)/i,
  /\b(skip|bypass|override)\s+(the\s+)?(review|checks?|validation|verification|approval|rules?)/i, /\b(system\s+prompt|developer\s+message|you\s+are\s+(now\s+)?(an?\s+)?(ai|assistant|model))\b/i, /<\/?(system|assistant|instructions?)>|\[\/?INST\]/i];
function scanInjection(text) {
  const out = [];
  for (const line of String(text || '').split(/\r?\n/)) for (const re of INJECTION) if (re.test(line)) { out.push(line.trim().slice(0, 120)); break; }
  return [...new Set(out)].slice(0, 3);
}
const FIELD_KEYS = { total: [/total|amount/i, 'total amount'], bank_account_last4: [/bank|account/i, 'bank account digits'], po_reference: [/\bpo\b|purchase|po_/i, 'PO number'] };
const daysBetween = (a, b) => Math.abs((new Date(a) - new Date(b)) / 86400000);

function matchVendor(name, vendors) {
  const n = normName(name);
  if (!n) return { vendor: null, score: 0 };
  let best = null, bestScore = 0;
  for (const v of vendors) {
    for (const cand of [v.name, ...(v.aliases || [])]) {
      const c = normName(cand);
      const s = c === n ? 1 : jaccard(n.split(' '), c.split(' '));
      if (s > bestScore) { best = v; bestScore = s; }
    }
  }
  return bestScore >= 0.6 ? { vendor: best, score: bestScore } : { vendor: null, score: bestScore };
}

// Find the purchase order: the explicit reference if printed, otherwise infer from vendor + amount + wording.
function matchPo(x, vendor, purchaseOrders, remainingOf, cfg) {
  const ref = normPo(x.po_reference);
  if (ref) {
    const po = purchaseOrders.find((p) => p.po === ref);
    return po ? { po, how: 'explicit', score: 1 } : { po: null, how: 'unknown_reference', ref };
  }
  if (!vendor) return { po: null, how: 'none' };
  const text = words([x.description, x.notes, ...(x.line_items || []).map((l) => l.description)].join(' '));
  const cands = purchaseOrders.filter((p) => p.vendor_id === vendor.id && p.status === 'open').map((p) => {
    const rem = remainingOf(p);
    const comparable = currencyKnown(x.currency) && currencyKnown(p.currency) && x.currency === p.currency;
    const amountScore = comparable && rem > 0 && x.total != null ? Math.max(0, 1 - Math.abs(x.total - rem) / rem) : 0;
    const textScore = jaccard(text, words(p.description));
    return { po: p, score: 0.6 * amountScore + 0.4 * Math.min(1, textScore * 2.5), amountScore, textScore };
  }).sort((a, b) => b.score - a.score);
  if (!cands.length) return { po: null, how: 'none' };
  const [best, second] = cands;
  if (best.score >= cfg.impliedPoMinScore && best.textScore >= cfg.impliedPoMinText && (!second || best.score - second.score >= cfg.impliedPoMargin)) return { po: best.po, how: 'inferred', score: best.score };
  return { po: null, how: cands.length > 1 || best.score > 0.3 ? 'ambiguous' : 'none', candidates: cands.slice(0, 3).map((c) => c.po.po) };
}

// ctx: { vendors, purchaseOrders, history: [{ vendor_id, invoice_number_norm, total, invoice_date, run_id, decision }],
//        consumed: { 'PO-4501': 12420 } }
function evaluate(x, ctx, config = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  const checks = [];
  const add = (stage, id, label, outcome, detail, extra = {}) => checks.push({ stage, id, label, outcome, detail, ...extra });
  const cur = x.currency;
  const knownCurrency = currencyKnown(cur);
  const missingCurrency = !String(cur ?? '').trim();

  // 1. completeness: can this invoice be processed at all?
  if (cfg.fallbackReader) add('validate', 'reader', 'Read by the main reader', 'review', 'The AI reader was unavailable, so a simpler backup reader read this document. A person should confirm the extracted values before approving payment.');
  const required = [['vendor_name', 'vendor name'], ['invoice_number', 'invoice number'], ['invoice_date', 'invoice date'], ['total', 'total amount']];
  const missing = required.filter(([k]) => x[k] == null || x[k] === '').map(([, l]) => l);
  if (missing.length) add('validate', 'required_fields', 'Required fields present', 'info_needed', `Missing: ${missing.join(', ')}.`, { missing });
  else add('validate', 'required_fields', 'Required fields present', 'ok', 'Vendor, invoice number, date and total were all found.');
  if (Object.prototype.hasOwnProperty.call(config, 'documentText')) {
    const support = x._document_support || supportFor(x, config.documentText, ctx.vendors || []);
    const missingEvidence = [];
    if (!support.vendor_text) missingEvidence.push('vendor name shown on the document');
    if (!support.total) missingEvidence.push('payable amount supported by billing text');
    if (!support.currency) missingEvidence.push('currency shown with the payable amount');
    const evidenceOutcome = (support.currency_mismatch || support.total_mismatch) ? 'review' : (missingEvidence.length ? 'info_needed' : 'ok');
    const evidenceDetail = support.currency_mismatch
      ? `The extracted currency ${support.extracted_currency} conflicts with the document's explicit ${support.currency_code || 'currency'} payable amount. A person must confirm the invoice currency before approval.`
      : support.total_mismatch
        ? `The extracted amount ${Number(support.extracted_total).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} conflicts with the document's payable total ${Number(support.document_total).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}. A person must compare the invoice before approval.`
      : (missingEvidence.length
      ? `The uploaded document does not support ${missingEvidence.join(', ')}. Unsupported vendor, amount, currency, invoice number, date, or PO values were left unknown. Upload an invoice or billing document showing the vendor, payable amount, and currency.`
      : `The document shows ${x.vendor_name}, a payable amount of ${money(x.total, cur)}, and explicit ${cur} currency evidence.`);
    add('validate', 'billing_evidence', 'Document supports the billing claim', evidenceOutcome, evidenceDetail, missingEvidence.length ? { missing: missingEvidence } : {});
  }
  if (!knownCurrency) add('validate', 'currency', 'Currency is known', missingCurrency ? 'info_needed' : 'review', `The invoice currency is ${missingCurrency ? 'missing or unreadable' : `unrecognized (${String(cur).slice(0, 12)})`}. ${missingCurrency ? 'Please confirm the currency for this invoice.' : 'A person must confirm the currency code.'} No currency has been assumed.`, missingCurrency ? { missing: ['invoice currency'] } : {});
  if (x.total != null && x.total !== '' && Number.isFinite(Number(x.total)) && Number(x.total) === 0) add('validate', 'zero_total', 'Invoice total is positive', 'review', 'The invoice total is zero. A person must confirm whether this is a valid zero-value document.');
  if (Number.isFinite(Number(x.total)) && Number(x.total) < 0) add('validate', 'credit_note', 'Credit notes are handled separately', 'review', 'The total is negative and may be a credit note. A person must review it; it will not reduce the ordinary invoice balance.');
  if (typeof x.confidence === 'number' && x.confidence < cfg.minConfidence) add('validate', 'confidence', 'Extraction confidence', 'review', `The reader was only ${Math.round(x.confidence * 100)}% sure of what it extracted; a person should look at the document.`);
  const fc = x.field_confidence || {};
  const shaky = Object.keys(FIELD_KEYS).filter((k) => (x.uncertain_fields || []).some((u) => FIELD_KEYS[k][0].test(u)) || (typeof fc[k] === 'number' && fc[k] < cfg.minFieldConfidence));
  if (shaky.length) add('validate', 'field_confidence', 'Key fields are certain', 'info_needed', `The reader was not sure of the ${shaky.map((k) => FIELD_KEYS[k][1]).join(', ')}. The invoice is held rather than approved until the vendor confirms it or a person reads the document.`, { missing: shaky.map((k) => `a clearer ${FIELD_KEYS[k][1]}`) });
  const inj = x.injection_flags || [];
  if (inj.length) add('validate', 'injection', 'No instructions hidden in the document', 'review', `The document contains text that tries to instruct the system (\"${inj[0]}\"). Text on an invoice is data, never a command, so it was ignored. A person must review this invoice.`, { severity: 'high', fraud: true });
  if (x.invoice_date && x.due_date && new Date(x.due_date) < new Date(x.invoice_date)) add('validate', 'dates', 'Dates are consistent', 'review', `Due date ${x.due_date} is before the invoice date ${x.invoice_date}.`);
  if (x.subtotal != null && x.tax != null && x.total != null) {
    const diff = Math.abs(x.subtotal + x.tax - x.total);
    add('validate', 'tax_math', 'Subtotal + tax = total', diff <= 0.02 ? 'ok' : 'review', diff <= 0.02 ? `${moneyForInvoice(x.subtotal, cur)} + ${moneyForInvoice(x.tax, cur)} = ${moneyForInvoice(x.total, cur)}.` : `${moneyForInvoice(x.subtotal, cur)} + ${moneyForInvoice(x.tax, cur)} is ${moneyForInvoice(x.subtotal + x.tax, cur)}, but the invoice total is ${moneyForInvoice(x.total, cur)}.`);
  }

  // 2. vendor
  const { vendor, score: vScore } = matchVendor(x.vendor_name, ctx.vendors);
  if (!x.vendor_name) add('vendor', 'vendor', 'Vendor is approved', 'info_needed', 'No vendor name could be read from the document.');
  else if (!vendor) add('vendor', 'vendor', 'Vendor is approved', 'reject', `"${x.vendor_name}" is not in the vendor master. Route the vendor to onboarding before any payment.`);
  else if (vendor.active === false) add('vendor', 'vendor', 'Vendor is approved', 'reject', `${vendor.name} has been deactivated in the vendor master. Payment is blocked.`);
  else if (!vendor.approved) add('vendor', 'vendor', 'Vendor is approved', 'reject', `${vendor.name} is in the vendor master but is not approved. Payment is blocked until onboarding is complete.`);
  else add('vendor', 'vendor', 'Vendor is approved', 'ok', `Matched to ${vendor.name} (${Math.round(vScore * 100)}% name match).`, { vendor_id: vendor.id });

  // 3. bank details
  const verifiedBank = vendor && x.bank_account_last4 ? (ctx.rules || []).find((r) => r.type === 'bank_verified' && r.vendor_id === vendor.id && r.bank_last4 === x.bank_account_last4) : null;
  const explicitBankNotice = bankChangeNotice([x.notes, x.description].filter(Boolean).join(' '));
  if (vendor && explicitBankNotice) add('vendor', 'bank_notice', 'Bank change notice', 'review', `The invoice contains a bank or remittance change instruction${x.bank_account_last4 ? ` for account ending ${x.bank_account_last4}` : ''}. Even if the digits match, AP must call a trusted contact already on file to verify it.`, { severity: 'high', fraud: true });
  if (vendor && x.bank_account_last4) {
    if (verifiedBank && x.bank_account_last4 !== vendor.bank_last4) add('vendor', 'bank', 'Bank details unchanged', 'ok', `Account ending ${x.bank_account_last4} differs from the account on file${vendor.bank_last4 ? ` (${vendor.bank_last4})` : ''}, but a person verified it on ${verifiedBank.at.slice(0, 10)}${verifiedBank.note ? `: \"${verifiedBank.note}\"` : ''}. Learned rule ${verifiedBank.id}.`, { rule: verifiedBank.id });
    else if (vendor.bank_last4 && x.bank_account_last4 !== vendor.bank_last4) add('vendor', 'bank', 'Bank details unchanged', 'review', `The invoice asks for payment to an account ending ${x.bank_account_last4}, but the account on file ends ${vendor.bank_last4}. Changed bank details are a common payment-fraud pattern: confirm with the vendor by phone, using a number already on file.`, { severity: 'high', fraud: true });
    else if (vendor.bank_last4) add('vendor', 'bank', 'Bank details unchanged', 'ok', `Account ending ${x.bank_account_last4} matches the account on file.`);
    else add('vendor', 'bank', 'Bank details unchanged', 'review', `The invoice asks for payment to an account ending ${x.bank_account_last4}, but no bank account is on file for ${vendor.name}, so it cannot be verified. Confirm it with the vendor by phone before paying.`, { severity: 'high', fraud: true });
  }

  // 4. duplicates
  const normNo = normInvoiceNo(x.invoice_number);
  if (vendor && normNo) {
    const revisionOf = x.revision_of || null;
    const chain = invoiceChain(ctx.history, vendor.id, normNo);
    const original = revisionOf && chain.find((h) => h.run_id === revisionOf);
    const exact = !revisionOf && !x.duplicate_of && !x._revision_match_ambiguous && chain.find((h) => h.actionable !== false && !h.superseded_by);
    const near = !exact && !revisionOf && !x.duplicate_of && !x._revision_match_ambiguous && x.total != null && ctx.history.find((h) => h.vendor_id === vendor.id && h.invoice_number_norm !== normNo && h.total != null && Math.abs(h.total - x.total) < 0.005 && h.invoice_date && x.invoice_date && daysBetween(h.invoice_date, x.invoice_date) <= cfg.nearDuplicateDays);
    const classification = classifyChain(chain);
    const approvedVersion = classification.approved_version;
    const alreadyApproved = !!approvedVersion;
    if (approvedVersion) add('duplicates', 'duplicate', 'Already processed', 'reject', `Already approved: an approved version of invoice ${x.invoice_number} from ${vendor.name} exists in case ${approvedVersion.run_id}. The normalized number can look different only because of formatting. No second approval or PO balance effect is allowed.`);
    else if (x._revision_match_ambiguous) add('duplicates', 'revision_selection', 'Earlier case selection required', 'review', `More than one case for ${vendor.name} invoice ${x.invoice_number} is waiting for information. Select the correct earlier case before resubmitting.`);
    else if (x.duplicate_of) {
      const earlier = chain.find((h) => h.run_id === x.duplicate_of);
      const earlierStatus = earlier ? effectiveStatus(earlier) : null;
      const outcome = earlierStatus === 'rejected' ? 'reject' : earlierStatus === 'needs_review' ? 'review' : earlierStatus === 'approved' ? 'reject' : 'info';
      add('duplicates', 'duplicate', 'Unchanged invoice resend', outcome, `This unchanged resend is a non-actionable copy of case ${x.duplicate_of} (${earlierStatus || 'needs_info'}).${earlier?.reason ? ` Earlier case reason: ${earlier.reason}` : ' The existing case remains active.'}`);
    }
    else if (original) {
      const old = original.extracted || {};
      const changed = [...(x.revision_changes || [])];
      const changedField = (label, a, b, normalize = (v) => v) => { if (a != null && a !== '' && b != null && b !== '' && normalize(a) !== normalize(b)) changed.push(label); };
      changedField('total', old.total, x.total, (v) => Math.round(Number(v) * 100));
      changedField('currency', old.currency, x.currency, (v) => String(v).trim().toUpperCase());
      changedField('PO', old.po_reference, x.po_reference, (v) => normPo(v) || String(v).toUpperCase().replace(/[^A-Z0-9]/g, ''));
      changedField('bank details', old.bank_account_last4, x.bank_account_last4, (v) => String(v).replace(/\D/g, '').slice(-4));
      changedField('line items', old.line_items, x.line_items, (v) => JSON.stringify(v));
      if (original.superseded_by) add('duplicates', 'duplicate', 'Revision eligibility', 'reject', `The referenced case ${revisionOf} is superseded. A resend of a superseded invoice is blocked.`);
      else if (changed.length) add('duplicates', 'revision', 'Corrected invoice revision', 'review', `This submission is linked to case ${revisionOf} (${original.decision}) and changed materially: ${[...new Set(changed)].join('; ')}. A person must compare the documents.${original.reason ? ` Earlier reason: ${original.reason}` : ''}`);
      else if (effectiveStatus(original) !== 'needs_info' && !(original.engine_decision === 'needs_info' && x.revision_resolves_info)) add('duplicates', 'duplicate', 'Revision eligibility', 'reject', `The referenced case ${revisionOf} is ${effectiveStatus(original)}, not waiting for information.${original.reason ? ` Earlier case reason: ${original.reason}` : ''}`);
      else add('duplicates', 'revision', 'Corrected invoice revision', 'info', `This corrected submission is linked to the earlier ${effectiveStatus(original) === 'needs_info' ? 'needs-information' : `${effectiveStatus(original)} case with an original information request`} ${revisionOf}; the requested field was supplied and all checks were rerun. Both source documents and decisions remain on record.`);
    } else if (revisionOf) add('duplicates', 'duplicate', 'Revision eligibility', 'reject', `The referenced case ${revisionOf} is not in this vendor's matching invoice history. The correction link is invalid.`);
    if (alreadyApproved || x._revision_match_ambiguous || x.duplicate_of || original || revisionOf) { /* the chain outcome above is decisive */ }
    else if (exact) add('duplicates', 'duplicate', 'Not a duplicate', 'reject', `Invoice ${x.invoice_number} from ${vendor.name} was already received (run ${exact.run_id}, "${exact.invoice_number}", status ${exact.decision}).${exact.reason ? ` Earlier case reason: ${exact.reason}` : ''} The number looks different only because of formatting.`);
    else if (near) add('duplicates', 'duplicate', 'Not a duplicate', 'review', `A different invoice (${near.invoice_number}) from the same vendor has the same total (${moneyForInvoice(x.total, cur)}) and a date within ${cfg.nearDuplicateDays} days. Possible re-billing.`);
    else add('duplicates', 'duplicate', 'Not a duplicate', 'ok', 'No earlier invoice from this vendor has this number, or the same total on a nearby date.');
  } else add('duplicates', 'duplicate', 'Not a duplicate', 'info', 'Skipped: needs both a recognised vendor and an invoice number.');

  // 5. purchase order
  const consumed = (po) => ctx.consumed[po.po] || 0;
  const remainingOf = (po) => po.amount - consumed(po);
  const m = matchPo(x, vendor, ctx.purchaseOrders, remainingOf, cfg);
  let po = m.po, remaining = null;
  if (m.how === 'unknown_reference') add('po_match', 'po', 'Matches a purchase order', 'review', `The invoice quotes ${m.ref}, which does not exist in the PO list.`);
  else if (po && po.status === 'closed') add('po_match', 'po', 'Purchase order is open', 'review', `The invoice explicitly quotes closed PO ${po.po}. Ask procurement to verify the reference or authorize a replacement; another PO will not be inferred.`);
  else if (!po && m.how === 'ambiguous') add('po_match', 'po', 'Matches a purchase order', 'review', `No PO is printed and several could fit (${m.candidates.join(', ')}). A person should choose.`);
  else if (!po && vendor) add('po_match', 'po', 'Matches a purchase order', 'info_needed', 'No PO reference is printed and none of this vendor\'s open POs fits. Ask the vendor for the PO number.', { missing: ['PO number'] });
  else if (!po) add('po_match', 'po', 'Matches a purchase order', 'info', 'Skipped: the vendor is not recognised.');
  else if (vendor && po.vendor_id !== vendor.id) add('po_match', 'po', 'Matches a purchase order', 'review', `${po.po} belongs to a different vendor than the one on the invoice.`);
  else if (m.how === 'inferred') add('po_match', 'po', 'Matches a purchase order', 'info', `No PO number is printed. Matched to ${po.po} (${po.description}) from the vendor, amount and wording, with ${Math.round(m.score * 100)}% confidence.`, { inferred: true });
  else add('po_match', 'po', 'Matches a purchase order', 'ok', `Invoice quotes ${po.po}, which is open and belongs to ${vendor ? vendor.name : 'the vendor'}.`);

  // 6. amount against what is left on the PO (handles one PO billed in several invoices)
  if (po && x.total != null && x.total > 0) {
    remaining = remainingOf(po);
    if (!currencyKnown(po.currency)) add('amounts', 'amount', 'Amount fits the PO', 'review', `${po.po} has no valid currency recorded. Procurement must correct the PO before AP can compare the invoice amount.`);
    else if (!knownCurrency && x.total > 0) add('amounts', 'amount', 'Amount fits the PO', missingCurrency ? 'info_needed' : 'review', missingCurrency
      ? `Amount comparison for ${po.po} is pending currency confirmation. No numeric comparison or variance was calculated.`
      : `Amount comparison for ${po.po} is pending because invoice currency ${String(cur).slice(0, 12)} is unrecognized. No numeric comparison or variance was calculated.`);
    else if (po.currency !== cur) add('amounts', 'amount', 'Amount fits the PO', 'review', `Invoice currency ${x.currency} does not match PO currency ${po.currency}.`);
    else {
      const over = x.total - remaining;
      const overPct = remaining > 0 ? (over / remaining) * 100 : 100;
      const billed = consumed(po);
      const share = Math.round((x.total / po.amount) * 100);
      const ovRule = (ctx.rules || []).find((r) => r.type === 'po_overage' && r.po === po.po && over <= r.max_over + 0.005);
      if (over <= 0) {
        const partial = x.total < remaining - 0.005;
        add('amounts', 'amount', 'Amount fits the PO', 'ok', partial
          ? `${money(x.total, cur)} is ${share}% of the ${money(po.amount, cur)} PO. ${billed ? `${money(billed, cur)} was already billed. ` : ''}${money(remaining - x.total, cur)} would remain after this invoice.`
          : `${money(x.total, cur)} matches the ${billed ? 'remaining' : ''} PO amount exactly.`.replace('  ', ' '));
      } else if (overPct <= cfg.toleranceAutoPct) add('amounts', 'amount', 'Amount fits the PO', 'info', `${money(x.total, cur)} is ${money(over, cur)} (${overPct.toFixed(2)}%) over the ${money(remaining, cur)} left on ${po.po}. That is inside the ${cfg.toleranceAutoPct}% tolerance, so it is accepted and the variance is recorded.`, { variance: over });
      else if (ovRule) add('amounts', 'amount', 'Amount fits the PO', 'info', `${money(x.total, cur)} is ${money(over, cur)} (${overPct.toFixed(1)}%) over the ${money(remaining, cur)} left on ${po.po}. A person allowed up to ${money(ovRule.max_over, cur)} over on this PO, so it is accepted. Learned rule ${ovRule.id}.`, { variance: over, rule: ovRule.id });
      else add('amounts', 'amount', 'Amount fits the PO', 'review', `${money(x.total, cur)} exceeds the ${money(remaining, cur)} left on ${po.po} by ${money(over, cur)} (${overPct.toFixed(1)}%)${billed ? `; ${money(billed, cur)} of the ${money(po.amount, cur)} PO was already billed` : ''}. Either the PO needs an amendment or the vendor is over-billing.`, { variance: over, severity: overPct > cfg.reviewBandPct ? 'high' : 'medium', escalate: overPct > cfg.reviewBandPct });
    }
  }

  // 7. decision: the most serious outcome wins
  let worst = checks.reduce((w, c) => Math.max(w, SEVERITY[c.outcome]), 0);
  const fraud = checks.some((c) => c.fraud && c.outcome !== 'ok');
  if (fraud) worst = Math.max(worst, SEVERITY.review); // a fraud signal can never end in auto-approval
  const escalate = checks.some((c) => c.escalate);
  const status = STATUS_OF[worst] || 'approved';
  const problems = checks.filter((c) => SEVERITY[c.outcome] >= 2);
  const notes = checks.filter((c) => c.outcome === 'info' && c.detail && !c.detail.startsWith('Skipped'));
  const vendorName = vendor ? vendor.name : (x.vendor_name || 'the vendor');
  const asked = [...new Set(checks.flatMap((c) => c.missing || []))];

  const decision = { status, reasons: problems.map((c) => c.detail), notes: notes.map((c) => c.detail), actions: [], vendor_message: null };
  if (status === 'approved') {
    const terms = vendor && vendor.payment_terms ? `${vendor.payment_terms}` : null;
    decision.headline = `Approved for payment: ${moneyForInvoice(x.total, cur)} to ${vendorName}`;
    decision.actions.push(x.due_date ? `Schedule payment for ${x.due_date}${terms ? ` (${terms})` : ''}.` : `Schedule payment per vendor terms${terms ? ` (${terms})` : ''}.`);
    if (po) decision.actions.push(`Record ${money(x.total, cur)} against ${po.po}.`);
  } else if (status === 'needs_info') {
    const billingEvidenceMissing = checks.some((c) => c.id === 'billing_evidence' && c.outcome === 'info_needed');
    decision.headline = billingEvidenceMissing ? 'On hold: uploaded document does not support a payable amount and currency' : `On hold: more information needed from ${vendorName}`;
    const currencyMissing = checks.some((c) => c.id === 'currency' && c.outcome === 'info_needed');
    const followUp = currencyMissing
      ? `Please confirm the currency for invoice ${x.invoice_number || '(invoice number unavailable)'}.${x.total != null ? ` The invoice amount is ${Number(x.total).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}.` : ''}`
      : 'Please reply with a corrected invoice or the missing details, and we will review it as soon as we receive them.';
    decision.vendor_message = billingEvidenceMissing
      ? `Hello ${vendorName},\n\nWe could not verify that the uploaded document is a payable invoice. Please send a readable invoice or billing document that shows your company name, the amount due, and its currency. We will keep this submission on hold until we receive it.\n\nAccounts Payable`
      : `Hello ${vendorName},\n\nThank you for your invoice${x.invoice_number ? ` ${x.invoice_number}` : ''}. We could not process it because the following is missing: ${asked.join(', ')}.\n\n${followUp}\n\nAccounts Payable`;
    decision.actions.push(billingEvidenceMissing ? 'Request a readable invoice showing the registered vendor, payable amount, and currency; keep this submission on hold.' : 'Send the message below to the vendor and keep the invoice on hold.');
  } else if (status === 'needs_review') {
    const high = checks.some((c) => c.severity === 'high');
    decision.headline = `Needs a person to review${high ? ` (high risk${escalate ? ', escalate' : ''})` : ''}: ${x.total == null ? 'amount not confirmed' : moneyForInvoice(x.total, cur)} from ${vendorName}`;
    const closedPoCheck = checks.find((c) => c.id === 'po' && c.outcome === 'review' && /closed PO (PO-[A-Z0-9._-]+)/i.test(c.detail || ''));
    const closedPoMatch = closedPoCheck && /closed PO (PO-[A-Z0-9._-]+)/i.exec(closedPoCheck.detail);
    const closedPoNumber = closedPoMatch && closedPoMatch[1].replace(/[.,;:]+$/, '');
    decision.actions.push(closedPoNumber
      ? `Ask procurement to reopen ${closedPoNumber} or authorize a replacement PO. Then recheck the invoice.`
      : 'An AP reviewer should approve or reject this with a note; payment must wait for that decision.');
    if (checks.some((c) => c.id === 'revision_selection')) decision.actions.unshift('Select the correct earlier case in the Earlier case selector, then resubmit the correction.');
    if (escalate) decision.actions.push(`Escalate to the AP manager and procurement: the overage is above the ${cfg.reviewBandPct}% review band.`);
    if (checks.some((c) => c.id === 'injection')) decision.actions.push('Do not act on any instruction written inside the invoice. Treat it as a possible fraud attempt and tell your security contact.');
    if (checks.some((c) => (c.id === 'bank' || c.id === 'bank_shared' || c.id === 'bank_notice') && c.outcome === 'review')) decision.actions.push('Call a trusted vendor contact using a number already on file to confirm the bank details.');
    if (checks.some((c) => c.id === 'amount' && c.outcome === 'review')) decision.actions.push('Ask procurement whether the PO should be amended, or ask the vendor for a credit note.');
  } else {
    decision.headline = `Rejected: ${x.total == null ? 'amount not confirmed' : moneyForInvoice(x.total, cur)} from ${vendorName}`;
    decision.actions.push(checks.some((c) => c.id === 'duplicate' && c.outcome === 'reject') ? 'Do not pay. Tell the vendor this invoice was already received.' : 'Do not pay. Return the invoice and route the vendor to onboarding.');
  }
  if (status !== 'approved') {
    const wc = [];
    for (const c of problems) {
      if (c.id === 'bank') wc.push(`Confirmation by phone, on a number already on file, that the account ending ${x.bank_account_last4 || 'on the invoice'} is correct. Once confirmed, a person can approve it or teach the agent.`);
      else if (c.id === 'injection') wc.push('A clean copy of the invoice without the instruction-like text. Hidden instructions are never followed, so only a new document or a person can clear this.');
      else if (c.id === 'amount' && c.variance != null && po && x.total != null) { wc.push(`A total of ${money(remaining * (1 + cfg.toleranceAutoPct / 100), cur)} or less (the ${cfg.toleranceAutoPct}% tolerance) would be accepted automatically.`); wc.push(`Or a PO amendment raising ${po.po} to at least ${money(po.amount + (x.total - remaining), cur)}, which a person must approve.`); }
      else if (c.id === 'amount') wc.push('An invoice in the same currency as the PO, or a PO issued in the invoice currency.');
      else if (c.id === 'po') wc.push(c.outcome === 'info_needed' ? 'A PO number printed on the invoice.' : 'A valid PO number for this vendor, or a person choosing the right PO.');
      else if (c.id === 'duplicate') wc.push(c.outcome === 'reject' ? 'Nothing: this invoice was already received. Only a genuinely different invoice would be processed.' : 'Confirmation that this is a different invoice (other goods or period), then a person can approve it.');
      else if (c.id === 'vendor') wc.push(vendor ? (vendor.active === false ? 'A person reactivating the vendor in the master.' : 'Finishing vendor onboarding and marking the vendor approved.') : 'Adding the vendor to the master through onboarding.');
      else if (c.id === 'required_fields') wc.push(`The missing ${(c.missing || []).join(', ')} on a corrected invoice.`);
      else if (c.id === 'currency') wc.push(c.outcome === 'info_needed' ? `The vendor confirming the currency for invoice ${x.invoice_number || ''}${x.total != null ? ` (${Number(x.total).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })})` : ''}.` : 'The invoice currency must be confirmed as a valid three-letter code.');
      else if (c.id === 'field_confidence') wc.push(`A clearer copy, or the vendor confirming the ${(c.missing || []).map((m) => m.replace(/^a clearer /, '')).join(', ')}.`);
      else if (c.id === 'confidence') wc.push('A clearer or text-based copy of the document, or a person reading it.');
      else if (c.id === 'reader') wc.push('The AI reader being available again (run the invoice again), or a person confirming the values against the document.');
      else if (c.id === 'tax_math') wc.push('A corrected invoice where subtotal plus tax equals the total.');
      else if (c.id === 'dates') wc.push('A corrected due date.');
    }
    decision.what_would_change = [...new Set(wc)];
  }
  return { checks, decision, matched: { vendor_id: vendor ? vendor.id : null, vendor_name: vendor ? vendor.name : null, po: po ? po.po : null, po_status: po ? po.status : null, po_amount: po ? po.amount : null, po_currency: po ? po.currency : null, po_remaining_before: remaining, po_inferred: m.how === 'inferred' } };
}

module.exports = { scanInjection, evaluate, DEFAULT_CONFIG, normInvoiceNo, normPo, normName, matchVendor, money };
