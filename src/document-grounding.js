const { parseAmount } = require('./offline');

const CURRENCY_TEXT = {
  USD: /\bUSD\b|\bUS\s+dollars?\b|\bUS\s*\$/i,
  CAD: /\bCAD\b|\bCanadian\s+dollars?\b/i,
  AUD: /\bAUD\b|\bAustralian\s+dollars?\b/i,
  NZD: /\bNZD\b|\bNew\s+Zealand\s+dollars?\b/i,
  EUR: /\bEUR\b|€/i,
  GBP: /\bGBP\b|£/i,
  INR: /\bINR\b|₹/i,
  JPY: /\bJPY\b|\bJapanese\s+yen\b/i,
  CHF: /\bCHF\b|\bSwiss\s+francs?\b/i,
};
const MONEY_CONTEXT = /\b(total|amount|due|payable|balance|charge|fee|price|cost|subtotal|grand|sum|payment|billing|bill|net|tax|gesamtbetrag|betrag|summe|zahlbar|netto|mwst|steuer|rechnung)\b/i;
const PAYABLE_TOTAL_CONTEXT = /\b(total|amount\s+due|balance\s+due|grand\s+total|payable|gesamtbetrag|endbetrag|summe|zu\s+zahlen|rechnungsbetrag)\b/i;
const BAD_NUMBER_CONTEXT = /\b(application|hall[ -]?ticket|student|candidate|registration|exam|examination|seat|roll)\b/i;
const NUMBER_LABEL = /\b(invoice|bill|billing|receipt|credit note|document|reference|ref\.?|voucher)\b.{0,24}(\b(no\.?|number|id|ref\.?|code)\b|#)|\b(no\.?|number|id|ref\.?|code)\b.{0,24}\b(invoice|bill|billing|receipt|credit note|document|reference|voucher)\b|\brechnungsnummer\b/i;
const DATE_LABEL = /\b(invoice|bill|billing|document|issued|issue|dated|receipt|credit note)\b.{0,24}\b(date|dated|on)\b|\b(date|dated)\b.{0,24}\b(invoice|bill|billing|document|issued|receipt|credit note)\b|\b(rechnungsdatum|belegdatum)\b/i;
const AMOUNT_TOKEN = /-?\d[\d.,']*\d|-?\d/g;
const normText = (s) => String(s || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const normName = (s) => normText(s).replace(/\b(inc|llc|ltd|co|corp|corporation|company|limited|pvt)\b/g, ' ').replace(/\s+/g, ' ').trim();

function vendorMentioned(vendor, lines) {
  const candidates = [vendor?.name, ...(vendor?.aliases || [])].map(normName).filter((s) => s && s.length > 3);
  const buyerAt = lines.findIndex((line) => /\b(bill\s+to|ship\s+to|customer|sold\s+to|client)\b/i.test(line));
  return lines.some((line, i) => {
    const n = normName(line);
    if (!candidates.some((c) => n.includes(c))) return false;
    return buyerAt < 0 || i < buyerAt || /\b(from|seller|supplier|vendor|remit\s+to|issued\s+by)\b/i.test(line);
  });
}

function nameMentioned(name, lines) {
  const candidate = normName(name);
  if (!candidate || candidate.length < 4) return false;
  const buyerAt = lines.findIndex((line) => /\b(bill\s+to|ship\s+to|customer|sold\s+to|client)\b/i.test(line));
  return lines.some((line, i) => {
    const normalized = normName(line);
    return normalized.includes(candidate) && (buyerAt < 0 || i < buyerAt || /\b(from|seller|supplier|vendor|remit\s+to|issued\s+by)\b/i.test(line));
  });
}

function hasCurrency(line, code) {
  const re = CURRENCY_TEXT[String(code || '').toUpperCase()];
  return !!re && re.test(line);
}

function detectCurrency(line) {
  const found = Object.entries(CURRENCY_TEXT).filter(([, re]) => re.test(line)).map(([code]) => code);
  return found.length === 1 ? found[0] : null;
}

function amountMatches(line, amount) {
  return [...line.matchAll(new RegExp(AMOUNT_TOKEN.source, 'g'))]
    .some((m) => Math.abs(parseAmount(m[0], /EUR|€|rechnung|mwst/i.test(line)) - Number(amount)) < 0.005);
}

function supportFor(x, text, vendors = []) {
  const lines = String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const vendor = vendors.find((v) => normName(v.name) === normName(x.vendor_name) || (v.aliases || []).some((a) => normName(a) === normName(x.vendor_name)));
  const vendorText = nameMentioned(x.vendor_name, lines);
  const vendorSupported = !!vendor && vendorText && vendorMentioned(vendor, lines);
  let totalLine = -1, currencyLine = -1, payableContext = false, currencyMismatch = false, totalMismatch = false, documentTotal = null;
  let currencyCode = null;
  if (x.total != null && Number.isFinite(Number(x.total)) && Number(x.total) > 0) {
    for (let i = 0; i < lines.length; i++) {
      if (!amountMatches(lines[i], x.total)) continue;
      const nearby = lines.slice(Math.max(0, i - 2), Math.min(lines.length, i + 3)).join(' ');
      let currencyIndex = lines.findIndex((l, j) => Math.abs(i - j) <= 1 && x.currency && hasCurrency(l, x.currency));
      if (currencyIndex < 0) currencyIndex = lines.findIndex((l, j) => Math.abs(i - j) <= 1 && detectCurrency(l));
      if (MONEY_CONTEXT.test(nearby)) {
        totalLine = i;
        currencyLine = currencyIndex;
        currencyCode = currencyIndex >= 0 ? detectCurrency(lines[currencyIndex]) || (x.currency ? String(x.currency).toUpperCase() : null) : null;
        currencyMismatch = !!x.currency && currencyCode !== String(x.currency).toUpperCase();
        payableContext = true;
        break;
      }
    }
  }
  if (x.total != null && Number.isFinite(Number(x.total)) && Number(x.total) > 0 && totalLine < 0) {
    for (let i = 0; i < lines.length; i++) {
      if (!PAYABLE_TOTAL_CONTEXT.test(lines[i])) continue;
      const candidate = [...lines[i].matchAll(new RegExp(AMOUNT_TOKEN.source, 'g'))]
        .map((m) => parseAmount(m[0], /EUR|€|rechnung|mwst/i.test(lines[i])))
        .find((v) => Number.isFinite(v) && v > 0);
      if (candidate == null) continue;
      documentTotal = candidate;
      totalMismatch = Math.abs(candidate - Number(x.total)) >= 0.005;
      let currencyIndex = lines.findIndex((l, j) => Math.abs(i - j) <= 1 && x.currency && hasCurrency(l, x.currency));
      if (currencyIndex < 0) currencyIndex = lines.findIndex((l, j) => Math.abs(i - j) <= 1 && detectCurrency(l));
      currencyLine = currencyIndex;
      currencyCode = currencyIndex >= 0 ? detectCurrency(lines[currencyIndex]) : null;
      currencyMismatch = !!x.currency && !!currencyCode && currencyCode !== String(x.currency).toUpperCase();
      totalLine = totalMismatch ? -1 : i;
      payableContext = !totalMismatch;
      break;
    }
  }
  const invoiceNoSupported = !!x.invoice_number && lines.some((line) =>
    normText(line).includes(normText(x.invoice_number)) && NUMBER_LABEL.test(line) && !BAD_NUMBER_CONTEXT.test(line));
  const billingDocument = /\b(invoice|bill|billing|receipt|credit note|payment request|account statement)\b/i.test(text);
  const invoiceDateSupported = !!x.invoice_date && lines.some((line) =>
    (DATE_LABEL.test(line) || (billingDocument && /^\s*(date|dated)\s*[:#-]/i.test(line))) && !BAD_NUMBER_CONTEXT.test(line) && (line.includes(x.invoice_date) || dateValueAppears(line, x.invoice_date)));
  const poSupported = !!x.po_reference && lines.some((line) => normText(line).includes(normText(x.po_reference)) && /\b(po|purchase\s+order)\b/i.test(line));
  return {
    available: lines.length > 0,
    vendor: vendorSupported,
    vendor_text: vendorText,
    total: totalLine >= 0 && payableContext,
    currency: currencyLine >= 0 && !currencyMismatch && (x.currency ? hasCurrency(lines[currencyLine], x.currency) : !!currencyCode),
    currency_mismatch: currencyMismatch,
    extracted_currency: x.currency || null,
    total_mismatch: totalMismatch,
    extracted_total: x.total ?? null,
    document_total: documentTotal,
    invoice_number: invoiceNoSupported,
    invoice_date: invoiceDateSupported,
    po: poSupported,
    currency_code: currencyCode,
    total_line: totalLine >= 0 ? lines[totalLine] : null,
    currency_line: currencyLine >= 0 ? lines[currencyLine] : null,
  };
}

function dateValueAppears(line, iso) {
  const [y, m, d] = String(iso).split('-');
  return line.includes(`${y}-${m}-${d}`) || line.includes(`${m}/${d}/${y}`) || line.includes(`${d}/${m}/${y}`) || line.includes(`${d}.${m}.${y}`) || line.includes(`${d} ${new Date(`${iso}T00:00:00Z`).toLocaleString('en-US', { month: 'long', timeZone: 'UTC' })} ${y}`);
}

function groundExtraction(x, text, vendors = []) {
  const out = { ...x };
  const priorSupport = x._document_support || null;
  const support = supportFor(out, text, vendors);
  if (priorSupport?.currency_mismatch && !support.currency_mismatch) {
    support.currency_mismatch = true;
    support.extracted_currency = priorSupport.extracted_currency;
  }
  if (priorSupport?.total_mismatch && !support.total_mismatch) {
    support.total_mismatch = true;
    support.extracted_total = priorSupport.extracted_total;
    support.document_total = priorSupport.document_total;
  }
  if (!support.vendor_text) out.vendor_name = null;
  if (!support.invoice_number) out.invoice_number = null;
  if (!support.invoice_date) out.invoice_date = null;
  if (!support.total) { out.total = null; out.subtotal = null; out.tax = null; }
  if (!support.currency) out.currency = null;
  if (!support.po) out.po_reference = null;
  if (!text) {
    out.vendor_name = null; out.invoice_number = null; out.invoice_date = null;
    out.total = null; out.subtotal = null; out.tax = null; out.currency = null; out.po_reference = null;
  }
  out._document_support = support;
  return out;
}

module.exports = { supportFor, groundExtraction };
