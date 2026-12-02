'use strict';

const REVIEW_OUTCOMES = new Set(['review', 'info_needed', 'reject']);
const GENERIC_EVIDENCE = /^(?:approved?|confirmed?|verified?|done|ok|yes|called|checked|complete|reviewed)$/i;

function usefulEvidence(value, minimum = 8) {
  const text = String(value || '').trim();
  return text.length >= minimum && !GENERIC_EVIDENCE.test(text);
}

function validBankVerification(value) {
  if (!value || value.outcome !== 'confirmed') return false;
  if (!['vendor_master', 'trusted_contact_on_file', 'procurement_approved_source'].includes(value.contact_source)) return false;
  if (!['phone_call_to_verified_number_on_file', 'secure_vendor_channel', 'in_person'].includes(value.method)) return false;
  const note = String(value.note || '').trim();
  if (!usefulEvidence(note, 3)) return false;
  return !(/(?:\bIBAN\b|\b(?:account|routing)\s*(?:number|no\.?|#)\b)/i.test(note) || /\d(?:[\s().-]*\d){7,}/.test(note));
}

function classifyFinding(check) {
  const id = String(check.id || 'unknown');
  const detail = String(check.detail || '');
  if (check.outcome === 'reject') {
    if (id === 'duplicate') return { category: 'hard_block', resolution: 'Do not approve an invoice already approved or previously received. Submit a genuinely different invoice if appropriate.' };
    if (id === 'vendor') return { category: 'correct_data', resolution: 'Correct vendor registration or approval status in the vendor master, then recheck the invoice.' };
    return { category: 'hard_block', resolution: 'Correct the underlying invoice or master data and rerun all checks.' };
  }

  if ((id === 'bank_notice' || id === 'bank') && check.outcome === 'review') {
    return { category: 'reviewer_evidence', evidence_type: 'bank_verification', resolution: 'Verify the instructions with a trusted vendor contact using a source on file. Record a confirmed outcome, contact source, method, and a specific note or reference.' };
  }
  if (id === 'duplicate' && check.outcome === 'review' && /Possible re-billing/i.test(detail)) {
    return { category: 'reviewer_evidence', evidence_type: 'duplicate_review', resolution: 'Compare the invoice against the nearby same-amount case. Record why it covers a different payable, period, or goods.' };
  }
  if (id === 'revision' && check.outcome === 'review') {
    return { category: 'reviewer_evidence', evidence_type: 'document_comparison', resolution: 'Compare the original and corrected documents and record which changed fields were verified against supporting invoice evidence.' };
  }

  if (id === 'po' || id === 'po_match') {
    if (/closed PO/i.test(detail) || /different vendor|belongs to a different vendor|does not exist/i.test(detail)) {
      return { category: 'procurement_recheck', resolution: 'Procurement must confirm a PO belonging to this vendor. Reopen the referenced PO, correct ownership, or authorize a specific replacement PO, then recheck against current records.' };
    }
    return { category: 'correct_data', resolution: 'Provide a valid PO number belonging to this vendor, then rerun all checks.' };
  }
  if (id === 'amount') {
    if (/exceeds|over the|overage|amendment|no valid currency recorded/i.test(detail)) {
      return { category: 'procurement_recheck', resolution: 'Procurement must amend the PO or authorize the overage under the configured policy. Recheck against the current PO balance.' };
    }
    if (/currency|comparison/i.test(detail)) {
      return { category: 'correct_data', resolution: 'Correct the invoice or PO currency using reliable currency evidence, then rerun the checks.' };
    }
    return { category: 'correct_data', resolution: 'Correct the invoice amount or PO data and rerun the checks against the remaining balance.' };
  }
  if (id === 'currency') return { category: 'correct_data', resolution: 'Correct the currency using reliable currency evidence that is explicit on the invoice (or corrected PO master data), then rerun all checks.' };
  if (id === 'billing_evidence') return { category: 'correct_data', resolution: 'Upload a corrected, readable invoice that explicitly supports the payable amount and currency, then rerun all checks.' };
  if (id === 'injection') {
    return { category: 'hard_block', resolution: 'Do not approve while instruction-like or suspicious content remains unresolved. Obtain a clean invoice and complete the security review.' };
  }
  if (id === 'duplicate' || id === 'revision_selection') {
    return { category: 'hard_block', resolution: 'Resolve the existing invoice chain or select the correct earlier case. An approved invoice can never be approved a second time.' };
  }
  if (id === 'zero_total' || id === 'credit_note') {
    return { category: 'hard_block', resolution: 'Use the credit-note or zero-value document workflow; this item cannot be approved as an ordinary payable invoice.' };
  }
  if (id === 'vendor') {
    return { category: 'correct_data', resolution: 'Resolve vendor identity and onboarding in the vendor master, then recheck the invoice.' };
  }
  if (id === 'required_fields' || id === 'field_confidence' || id === 'confidence' || id === 'reader' || id === 'extract') {
    return { category: 'correct_data', resolution: 'Provide a clearer invoice or corrected extracted fields supported by the document, then rerun the checks.' };
  }
  if (id === 'tax_math' || id === 'dates') {
    return { category: 'correct_data', resolution: 'Obtain corrected invoice data that resolves this discrepancy, then rerun all checks.' };
  }
  return { category: 'correct_data', resolution: 'Correct or substantiate this finding with its source evidence and rerun all checks.' };
}

function manualApprovalEligibility(checks, evidence = {}, gates = {}) {
  const findings = [];
  const seen = new Set();
  for (const check of checks || []) {
    if (!REVIEW_OUTCOMES.has(check.outcome)) continue;
    const key = `${check.stage || ''}:${check.id || ''}:${check.label || ''}:${check.outcome}:${check.detail || ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const policy = classifyFinding(check);
    const item = { id: check.id, label: check.label || check.id, outcome: check.outcome, detail: check.detail || '', ...policy };
    if (policy.category === 'reviewer_evidence') {
      const proof = evidence[policy.evidence_type];
      if (policy.evidence_type === 'bank_verification') item.resolved = validBankVerification(evidence.verification);
      else if (policy.evidence_type === 'duplicate_review') item.resolved = proof?.outcome === 'distinct_invoice' && usefulEvidence(proof.reference, 8);
      else if (policy.evidence_type === 'document_comparison') item.resolved = proof?.outcome === 'compared' && usefulEvidence(proof.reference, 8);
    } else item.resolved = false;
    findings.push(item);
  }
  const unresolved = findings.filter((item) => !item.resolved);
  const blockers = unresolved.filter((item) => item.category !== 'reviewer_evidence');
  const requiredEvidence = unresolved.filter((item) => item.category === 'reviewer_evidence');
  if (gates.requiresRecheck && !gates.recheckReady) {
    const gate = { id: 'procurement_recheck', label: 'Current data recheck', outcome: 'review', category: 'procurement_recheck', detail: '', resolution: 'Procurement must correct or authorize the PO or amount, then recheck against current vendor, PO, currency, and remaining-balance data.', resolved: false };
    findings.push(gate); unresolved.push(gate); blockers.push(gate);
  }
  return {
    eligible: unresolved.length === 0,
    ready_for_review: blockers.length === 0,
    findings,
    unresolved,
    blockers,
    required_evidence: requiredEvidence,
    requires_recheck: blockers.some((item) => item.category === 'procurement_recheck'),
  };
}

module.exports = { manualApprovalEligibility, classifyFinding, validBankVerification, usefulEvidence };
