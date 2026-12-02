// Shared policy helpers for invoice history, corrections, and settlement.
// A chain is identified only by resolved vendor ID plus normalized invoice number.
function effectiveStatus(run) {
  return run?.effective_decision || run?.override?.to || run?.settlement?.to || run?.decision_status || run?.decision || null;
}

function isActiveCase(run) {
  return !!run && run.actionable !== false && !run.superseded_by;
}

function canRevise(run) {
  return isActiveCase(run) && ['needs_info', 'needs_review', 'rejected'].includes(effectiveStatus(run));
}

function invoiceChain(history, vendorId, invoiceNumberNorm) {
  if (!vendorId || !invoiceNumberNorm) return [];
  return (history || []).filter((entry) => entry.vendor_id === vendorId && entry.invoice_number_norm === invoiceNumberNorm);
}

function classifyChain(chain, sourceSha256 = null, exceptRunId = null) {
  const allVersions = (chain || []).filter((entry) => entry.run_id !== exceptRunId);
  const approvedVersion = allVersions.find((entry) => effectiveStatus(entry) === 'approved') || null;
  if (approvedVersion) return { kind: 'already_approved', approved_version: approvedVersion };
  const eligible = allVersions.filter(canRevise);
  if (!eligible.length) return { kind: 'new_invoice', approved_version: null, prior_version: null };
  if (eligible.length > 1) return { kind: 'selection_required', candidates: eligible };
  const exactVersion = sourceSha256
    ? eligible.find((entry) => entry.source_sha256 && entry.source_sha256 === sourceSha256) || null
    : null;
  if (exactVersion) return { kind: 'unchanged_resend', prior_version: exactVersion };
  return { kind: 'revision', approved_version: null, prior_version: eligible[0] };
}

module.exports = { effectiveStatus, isActiveCase, canRevise, invoiceChain, classifyChain };
