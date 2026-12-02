// Small dependency-free CSV/XLSX reader for the two master-data files. Excel cell values are
// returned as strings so identifiers and bank digits keep leading zeroes.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

function parseCsv(input) {
  const s = String(input).replace(/^\uFEFF/, ''); const rows = []; let row = [], cell = '', quoted = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) { if (c === '"' && s[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') quoted = false; else cell += c; }
    else if (c === '"') quoted = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && s[i + 1] === '\n') i++; row.push(cell); cell = ''; if (row.some((x) => x !== '')) rows.push(row); row = []; }
    else cell += c;
  }
  row.push(cell); if (row.some((x) => x !== '')) rows.push(row);
  if (!rows.length) return [];
  const headers = rows.shift().map((x) => x.trim());
  return rows.map((cells) => Object.fromEntries(headers.map((h, i) => [h, cells[i] ?? ''])));
}

function xmlDecode(s) { return String(s).replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&#x([\da-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16))); }
function zipEntries(buffer) {
  let eocd = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 65558); i--) if (buffer.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('Not a valid XLSX/ZIP workbook.');
  const count = buffer.readUInt16LE(eocd + 10); let p = buffer.readUInt32LE(eocd + 16); const out = new Map();
  for (let n = 0; n < count; n++) {
    if (buffer.readUInt32LE(p) !== 0x02014b50) throw new Error('Invalid XLSX directory.');
    const method = buffer.readUInt16LE(p + 10), compressed = buffer.readUInt32LE(p + 20), nl = buffer.readUInt16LE(p + 28), el = buffer.readUInt16LE(p + 30), cl = buffer.readUInt16LE(p + 32), local = buffer.readUInt32LE(p + 42);
    const name = buffer.subarray(p + 46, p + 46 + nl).toString(); const ln = buffer.readUInt16LE(local + 26), le = buffer.readUInt16LE(local + 28); const start = local + 30 + ln + le;
    const raw = buffer.subarray(start, start + compressed); const value = method === 0 ? raw : method === 8 ? zlib.inflateRawSync(raw) : null;
    if (!value) throw new Error(`Unsupported XLSX compression method in ${name}.`);
    out.set(name, value.toString('utf8')); p += 46 + nl + el + cl;
  }
  return out;
}
function parseXlsx(buffer, sheetName) {
  const files = zipEntries(buffer); const wb = files.get('xl/workbook.xml');
  if (!wb) throw new Error('Workbook metadata is missing.');
  const sheets = [...wb.matchAll(/<sheet\b([^>]*)\/?\s*>/g)].map((m) => ({ name: /\bname="([^"]+)"/.exec(m[1])?.[1], id: /\br:id="([^"]+)"/.exec(m[1])?.[1] }));
  const chosen = sheetName ? sheets.find((s) => xmlDecode(s.name) === sheetName) : sheets[0];
  if (!chosen) throw new Error(sheetName ? `Worksheet "${sheetName}" was not found.` : 'Workbook has no worksheet.');
  const rels = files.get('xl/_rels/workbook.xml.rels') || ''; const rel = [...rels.matchAll(/<Relationship\b([^>]*)\/?\s*>/g)].map((m) => ({ id: /\bId="([^"]+)"/.exec(m[1])?.[1], target: /\bTarget="([^"]+)"/.exec(m[1])?.[1] })).find((x) => x.id === chosen.id);
  const target = rel?.target?.replace(/^\//, '').replace(/^xl\//, '') || 'worksheets/sheet1.xml'; const sheet = files.get(`xl/${target}`);
  if (!sheet) throw new Error('Selected worksheet data is missing.');
  const stringsXml = files.get('xl/sharedStrings.xml') || ''; const strings = [...stringsXml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)].map((m) => [...m[1].matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((t) => xmlDecode(t[1])).join(''));
  const styles = files.get('xl/styles.xml') || '';
  const formats = new Map([...styles.matchAll(/<numFmt\b([^>]*)\/?\s*>/g)].map((m) => [Number(/\bnumFmtId="(\d+)"/.exec(m[1])?.[1]), xmlDecode(/\bformatCode="([^"]*)"/.exec(m[1])?.[1] || '')]));
  const xfs = /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(styles)?.[1] || '';
  const styleFmt = [...xfs.matchAll(/<xf\b([^>]*)\/?\s*>/g)].map((m) => formats.get(Number(/\bnumFmtId="(\d+)"/.exec(m[1])?.[1])) || '');
  const rows = [...sheet.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)].map((m) => [...m[1].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)].map((c) => {
    const ref = /\br="([A-Z]+)\d+"/.exec(c[1])?.[1] || 'A'; let col = 0; for (const ch of ref) col = col * 26 + ch.charCodeAt(0) - 64; const type = /\bt="([^"]+)"/.exec(c[1])?.[1]; const v = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(c[2])?.[1] ?? [...c[2].matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((t) => xmlDecode(t[1])).join('');
    let value = xmlDecode(type === 's' ? strings[Number(v)] ?? '' : v);
    const style = Number(/\bs="(\d+)"/.exec(c[1])?.[1] || 0), fmt = styleFmt[style] || '';
    const zeros = /^0+$/.exec(fmt);
    if (!type && zeros && /^\d+$/.test(value)) value = value.padStart(zeros[0].length, '0');
    return [col - 1, value];
  }));
  const matrix = rows.map((cells) => { const a = []; for (const [i, v] of cells) a[i] = v; return a; });
  while (matrix.length && !matrix[0]?.some((x) => String(x || '').trim())) matrix.shift();
  if (!matrix.length) return [];
  const heads = matrix.shift().map((x) => String(x || '').trim());
  return matrix.filter((r) => r.some((x) => String(x || '').trim())).map((r) => Object.fromEntries(heads.map((h, i) => [h, r[i] ?? ''])));
}

function readTable(file, sheet) {
  const ext = path.extname(file).toLowerCase(); const b = fs.readFileSync(file);
  if (ext === '.csv') return parseCsv(b.toString('utf8'));
  if (ext === '.xlsx') return parseXlsx(b, sheet);
  throw new Error(`Unsupported file extension "${ext}" (use .csv or .xlsx).`);
}
function loadConfig(configFile = process.env.DATA_SOURCES_CONFIG || path.join(__dirname, '..', 'config', 'data-sources.json')) {
  if (!fs.existsSync(configFile)) return { configured: false, configFile };
  const c = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  if (!c.vendors || !c.purchase_orders) throw new Error(`Configure both vendors and purchase_orders paths in ${configFile}.`);
  return { configured: true, configFile, vendors: path.resolve(path.dirname(configFile), c.vendors), purchase_orders: path.resolve(path.dirname(configFile), c.purchase_orders), vendor_sheet: c.vendor_sheet, purchase_orders_sheet: c.purchase_orders_sheet };
}
const normHead = (s) => String(s || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
function validateTables(config) {
  const problems = [];
  const table = (kind, file, sheet, headers, required, aliases = {}) => {
    let rows;
    try { rows = readTable(file, sheet); } catch (e) { problems.push(`${kind} file "${file}": ${e.message}`); return []; }
    if (!rows.length) { problems.push(`${kind} file "${file}": no data rows were found.`); return []; }
    const mapping = new Map(Object.keys(rows[0]).map((h) => [normHead(h), h]));
    for (const [canonical, names] of Object.entries(aliases)) if (!mapping.has(canonical)) for (const alias of names) if (mapping.has(alias)) { mapping.set(canonical, mapping.get(alias)); break; }
    for (const h of required) if (!mapping.has(h)) problems.push(`${kind} file "${file}", header row, column "${h}": required column is missing (accepted: ${(aliases[h] || [h]).join(', ')}).`);
    return rows.map((r, i) => {
      const rowNo = i + 2; const get = (h) => String(r[mapping.get(h)] ?? '').trim(); const result = {};
      for (const h of headers) result[h] = get(h);
      return { result, rowNo, file };
    });
  };
  const vRows = table('Vendor', config.vendors, config.vendor_sheet, ['vendor_id','name','approval_status','active_status','bank_last4','aliases','payment_terms'], ['vendor_id','name','approval_status','active_status'], { vendor_id:['id'], approval_status:['approved'], active_status:['active'] });
  const pRows = table('Purchase order', config.purchase_orders, config.purchase_orders_sheet, ['po_number','vendor_id','authorized_amount','currency','status','description'], ['po_number','vendor_id','authorized_amount','currency','status'], { po_number:['po'], authorized_amount:['amount'] });
  const vendorRows = [], poRows = [], ids = new Set(), pos = new Set();
  for (const { result: r, rowNo, file } of vRows) {
    const fail = (col, why) => problems.push(`Vendor file "${file}", row ${rowNo}, column "${col}": ${why}`);
    const id = r.vendor_id, approval = r.approval_status.toLowerCase(), active = r.active_status.toLowerCase();
    if (!id) fail('vendor_id', 'value is required.'); else if (ids.has(id)) fail('vendor_id', `duplicate ID "${id}".`); else ids.add(id);
    if (!r.name) fail('name', 'value is required.');
    if (!['approved','not_approved','unapproved','pending','true','false','yes','no','1','0'].includes(approval)) fail('approval_status', `unrecognized approval value "${r.approval_status}"; use approved or not_approved.`);
    if (!['active','inactive','true','false','yes','no','1','0'].includes(active)) fail('active_status', `unrecognized status "${r.active_status}"; use active or inactive.`);
    if (r.bank_last4 && !/^\d{4}$/.test(r.bank_last4)) fail('bank_last4', 'must be exactly four digits stored as text.');
    vendorRows.push({ id, name:r.name, aliases:r.aliases ? r.aliases.split(/[|;]/).map((x)=>x.trim()).filter(Boolean) : [], approved:['approved','true','yes','1'].includes(approval), active:['active','true','yes','1'].includes(active), bank_last4:r.bank_last4 || null, payment_terms:r.payment_terms || null });
  }
  for (const { result: r, rowNo, file } of pRows) {
    const fail = (col, why) => problems.push(`Purchase order file "${file}", row ${rowNo}, column "${col}": ${why}`);
    const id = r.po_number, amount = Number(r.authorized_amount), currency = r.currency.toUpperCase(), status = r.status.toLowerCase();
    if (!id) fail('po_number','value is required.'); else if (pos.has(id)) fail('po_number',`duplicate PO "${id}".`); else pos.add(id);
    if (!r.vendor_id) fail('vendor_id','value is required.'); else if (!ids.has(r.vendor_id)) fail('vendor_id',`unknown vendor ID "${r.vendor_id}".`);
    if (!r.authorized_amount || !Number.isFinite(amount) || amount <= 0) fail('authorized_amount','must be a positive number.');
    if (!/^[A-Z]{3}$/.test(currency)) fail('currency',`invalid currency "${r.currency}"; use a 3-letter code.`);
    if (!['open','closed'].includes(status)) fail('status',`unrecognized status "${r.status}"; use open or closed.`);
    poRows.push({ po:id, vendor_id:r.vendor_id, amount, currency, status, description:r.description || '' });
  }
  if (problems.length) { const e = new Error(problems.join('\n')); e.code = 'IMPORT_VALIDATION'; throw e; }
  return { vendors: vendorRows, purchase_orders: poRows };
}
module.exports = { parseCsv, parseXlsx, readTable, loadConfig, validateTables };
