// Offline reader: a rule-based fallback so the demo never dies when the AI is unavailable (no key, no network, rate limit).
// Text PDFs are parsed with patterns. Images cannot be read without a vision model, so only the bundled sample scans are
// recognised (by file hash). Anything else raises an error and the pipeline routes the invoice to a person.
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const MONTHS = ['january','february','march','april','may','june','july','august','september','october','november','december'];
const pad = (n) => String(n).padStart(2, '0');
const iso = (y, m, d) => (m >= 1 && m <= 12 && d >= 1 && d <= 31 ? `${y}-${pad(m)}-${pad(d)}` : null);

function parseDate(s, notBefore) {
  if (!s) return null; s = s.trim();
  let m = s.match(/(\d{4})-(\d{2})-(\d{2})/); if (m) return iso(+m[1], +m[2], +m[3]);
  m = s.match(/(\d{1,2})\s+([A-Za-z]{3,9})\.?,?\s+(\d{4})/);
  if (m) { const mi = MONTHS.findIndex((x) => x.startsWith(m[2].toLowerCase().slice(0, 3))); return mi >= 0 ? iso(+m[3], mi + 1, +m[1]) : null; }
  m = s.match(/([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})/);
  if (m) { const mi = MONTHS.findIndex((x) => x.startsWith(m[1].toLowerCase().slice(0, 3))); return mi >= 0 ? iso(+m[3], mi + 1, +m[2]) : null; }
  m = s.match(/(\d{1,2})\.(\d{1,2})\.(\d{4})/); if (m) return iso(+m[3], +m[2], +m[1]); // dotted dates are day.month.year
  m = s.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (m) {
    const a = +m[1], b = +m[2], y = +m[3];
    const us = iso(y, a, b), eu = iso(y, b, a);
    if (a > 12) return eu; if (b > 12) return us;
    if (a === b) return us;
    if (notBefore) { const ok = (d) => d && d >= notBefore; if (ok(us) && !ok(eu)) return us; if (ok(eu) && !ok(us)) return eu; }
    return null; // genuinely ambiguous: do not guess
  }
  return null;
}
// Amounts in US (1,234.56), German (1.234,56), Swiss (1'234.56) and plain (1234,56) formats.
function parseAmount(tok, eu) {
  let t = tok.replace(/[\s']/g, ''); const lc = t.lastIndexOf(','), ld = t.lastIndexOf('.'), dots = (t.match(/\./g) || []).length, commas = (t.match(/,/g) || []).length;
  if (lc >= 0 && ld >= 0) t = lc > ld ? t.replace(/\./g, '').replace(',', '.') : t.replace(/,/g, '');
  else if (lc >= 0) t = commas === 1 && /,\d{1,2}$/.test(t) ? t.replace(',', '.') : t.replace(/,/g, '');
  else if (dots > 1 || (dots === 1 && eu && /\.\d{3}$/.test(t))) t = t.replace(/\./g, '');
  return Number(t);
}
const num = (s, eu) => { const m = String(s || '').match(/-?\d[\d.,']*\d|-?\d/g); return m ? parseAmount(m[m.length - 1], eu) : null; };
const find = (text, re) => { const m = text.match(re); return m ? m[1].trim() : null; };

function extractText(text) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const T = lines.join('\n');
  const eu = /EUR|€|rechnung|mwst|gesamtbetrag/i.test(T);
  const vendor = lines.find((l) => !/^(tax\s+)?invoice|statement|bill\b|^rechnung/i.test(l)) || null;
  const invoice_number = find(T, /(?:invoice\s*(?:#|no\.?|number)|bill\s*no\.?|rechnungs?\s*(?:nr\.?|nummer))\s*[:#]?\s*([A-Za-z0-9][A-Za-z0-9\-\/]*)/i);
  const invoice_date = parseDate(find(T, /(?:invoice\s*date|rechnungsdatum|date|issued)\s*:?\s*(.+)/i));
  const due_date = parseDate(find(T, /(?:payment\s*due|due\s*date|f[äa]lligkeits?datum|zahlbar\s*bis)\s*:?\s*(.+)/i) || find(T, /payment due\s+(\S+)/i), invoice_date);
  const po = find(T, /\b(PO[\s\-#:]*\d{3,})/i);
  const bank = find(T, /ending\s+(\d{4})/i);
  const lineWith = (re) => lines.find((l) => re.test(l));
  const totalLine = lineWith(/^(total\s*due|amount\s*due|gesamtbetrag|rechnungsbetrag|summe|total\b(?!\s*tax))/i) || lineWith(/(total\s*due|amount\s*due)/i) || lineWith(/\btotal\b/i);
  const subLine = lineWith(/sub-?total|zwischensumme|netto/i);
  const taxLine = lineWith(/^((sales\s+)?tax\b(?!\s*included)|mwst|ust)/i);
  const notes = lines.filter((l) => /notice|banking details|bank details|changed/i.test(l)).join(' ') || null;
  const cur = /USD|\$/.test(T) ? 'USD' : /EUR|€/.test(T) ? 'EUR' : /GBP|£/.test(T) ? 'GBP' : /INR|₹|Rs\./.test(T) ? 'INR' : null;
  const di = lines.findIndex((l) => /^description\b/i.test(l));
  const descriptionRows = di >= 0 ? lines.slice(di + 1).filter((l) => !/^(?:total|sub-?total|tax|bank|remit|sales tax)\b/i.test(l) && !/^\d/.test(l)) : [];
  const description = descriptionRows.map((l) => l.replace(/\s+\d+(?:[.,]\d+)?\s+[\d,.]+\s+[\d,.]+$/, '').trim()).filter(Boolean).join(', ') || null;
  const found = [vendor, invoice_number, invoice_date, totalLine].filter(Boolean).length;
  return {
    vendor_name: vendor, invoice_number, invoice_date, due_date, currency: cur,
    subtotal: subLine ? num(subLine, eu) : null, tax: taxLine ? num(taxLine, eu) : null, total: totalLine ? num(totalLine, eu) : null,
    po_reference: po ? po.toUpperCase().replace(/\s+/g, '') : null, bank_account_last4: bank,
    description: description ? description.replace(/\s{2,}.*$/, '') : null, notes, line_items: [],
    confidence: found === 4 ? 0.82 : 0.55, uncertain_fields: [],
  };
}

let _hashes;
function sampleByHash(buf) {
  const dir = path.join(__dirname, '..', 'samples');
  if (!_hashes) {
    _hashes = {};
    try { for (const s of JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'))) _hashes[crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, s.file))).digest('hex')] = s; } catch { /* no samples */ }
  }
  return _hashes[crypto.createHash('sha256').update(buf).digest('hex')] || null;
}

async function extract(source) {
  if (source.kind === 'text') return extractText(source.text);
  const s = sampleByHash(Buffer.from(source.base64, 'base64'));
  if (s) return { ...s.truth, notes: null, line_items: [], confidence: 0.6, uncertain_fields: s.truth.invoice_number ? [] : ['invoice_number'], _recorded: true };
  throw new Error('Offline mode cannot read arbitrary scanned images; an AI key is required for that.');
}
module.exports = { extract, extractText, parseDate, parseAmount, num };
