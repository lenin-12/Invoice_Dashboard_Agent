// Evidence: for each extracted field, find the line of the document's own text it came from, so a person can check it.
const { parseDate, parseAmount } = require('./offline');
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9äöüß]+/g, '');
const amounts = (line, eu) => (line.match(/-?\d[\d.,']*\d|-?\d/g) || []).map((t) => parseAmount(t, eu));

function evidence(x, text) {
  if (!text || !x) return null;
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean), eu = /EUR|€|rechnung|mwst/i.test(text), out = {};
  const pick = (key, test, prefer) => { const hits = lines.filter(test); out[key] = hits.length ? (prefer && hits.find((l) => prefer.test(l))) || hits[0] : null; };
  for (const k of ['vendor_name', 'invoice_number', 'description']) if (x[k]) pick(k, (l) => norm(l).includes(norm(x[k])));
  if (x.po_reference) pick('po_reference', (l) => norm(l).includes(norm(x.po_reference).replace(/^po/, 'po')));
  for (const k of ['invoice_date', 'due_date']) if (x[k]) pick(k, (l) => parseDate(l) === x[k], k === 'due_date' ? /due|f[äa]llig|zahlbar/i : /invoice|rechnungs?datum|date/i);
  const money = { total: /total|amount|gesamt|summe/i, subtotal: /sub|netto|zwischen/i, tax: /tax|mwst|ust/i };
  for (const [k, pref] of Object.entries(money)) if (x[k] != null) pick(k, (l) => amounts(l, eu).some((v) => Math.abs(v - x[k]) < 0.005), pref);
  if (x.bank_account_last4) pick('bank_account_last4', (l) => l.includes(x.bank_account_last4) && /account|bank|ending|konto|iban/i.test(l));
  return out;
}
module.exports = { evidence };
