// HTTP server (no framework needed): upload or pick a sample -> live run over Server-Sent Events -> dashboard + review.
// Security headers, strict input validation, rate limiting, sanitized errors. Optional CORS (set CORS_ORIGIN) for a separate front end.
try { require('dotenv').config(); } catch { /* .env support is optional */ }
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { processInvoice, sanitizeUserError } = require('./pipeline');
const { openStore, DB_DRIVER } = require('./store');
const { DEFAULT_CONFIG } = require('./rules');
const extractLib = require('./extract');
const { replay } = require('./replay');
const { evidence } = require('./evidence');
const { applyCors, clientIp, createRateLimiter } = require('./net');
const { loadConfig, validateTables } = require('./master-data');
const { effectiveStatus, canRevise } = require('./resubmission-policy');

const ROOT = path.join(__dirname, '..');
const MAX_BYTES = 15 * 1024 * 1024;
const CORS_ORIGIN = process.env.CORS_ORIGIN || ''; // comma-separated exact origins; * host wildcards are for preview deployments
const CORS_ORIGINS = CORS_ORIGIN.split(',').map((x) => x.trim()).filter(Boolean);
// Optional edit lock for a shared/deployed link: set ADMIN_KEY and only someone with the key can change vendors, POs,
// settle invoices or clear history. Anyone can still upload invoices and look around. Unset = everything open (local use).
const ADMIN_KEY = process.env.ADMIN_KEY || '';
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();
const isAdmin = (req) => !ADMIN_KEY || crypto.timingSafeEqual(sha(req.headers['x-admin-key'] || ''), sha(ADMIN_KEY));
const store = openStore();
// If private company files are configured, apply only after both have validated successfully.
// A failed startup import leaves the database's previous valid master intact.
try {
  const dc = loadConfig();
  if (dc.configured) store.replaceMasterData(validateTables(dc));
} catch (e) { console.error(`Configured master data was not applied; keeping the previous dataset: ${e.message}`); }
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'samples', 'manifest.json'), 'utf8'));
const tour = JSON.parse(fs.readFileSync(path.join(ROOT, 'samples', 'tour.json'), 'utf8'));
// Built-in samples and the edge-case tour use throwaway stores, never live history or PO balances.
const sandboxes = new Map();
function newSandbox(id) {
  // A tour always uses the bundled demo reference set, never configured client master data.
  const sb = openStore(':memory:');
  sandboxes.set(id, sb);
  if (sandboxes.size > 20) {
    const oldest = sandboxes.keys().next().value;
    sandboxes.get(oldest)?.close();
    sandboxes.delete(oldest);
  }
  return sb;
}
const SB_ID = /^(?:tour|demo)_[a-f0-9]{8}$/;
let model = null, modelError = null;
if (process.env.OPENAI_API_KEY && process.env.EXTRACTOR !== 'offline') {
  try { model = extractLib.createModel(); } catch (e) { modelError = sanitizeUserError(e, 'AI model initialization failed.'); }
}
const engine = () => (model ? 'ai' : 'offline');

const jobs = new Map();
let queue = Promise.resolve();

const perIpLimit = createRateLimiter({ limit: Math.max(1, Number(process.env.RATE_LIMIT_PER_MIN) || 10), windowMs: 60_000 });
const globalHourlyLimit = createRateLimiter({ limit: Math.max(1, Number(process.env.GLOBAL_RUNS_PER_HOUR) || 120), windowMs: 3_600_000 });
const trustProxy = process.env.TRUST_PROXY === '1';

const headers = (extra = {}, { frame = true } = {}) => ({
  'x-content-type-options': 'nosniff', ...(frame ? { 'x-frame-options': 'DENY' } : {}), 'referrer-policy': 'no-referrer',
  'cross-origin-resource-policy': 'same-origin', ...extra,
});
const json = (res, code, obj) => { res.writeHead(code, headers({ 'content-type': 'application/json', 'cache-control': 'no-store' })); res.end(JSON.stringify(obj)); };
const mime = { '.html': 'text/html; charset=utf-8', '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.json': 'application/json' };
const guessMime = (n) => (/\.png$/i.test(n) ? 'image/png' : /\.jpe?g$/i.test(n) ? 'image/jpeg' : /\.webp$/i.test(n) ? 'image/webp' : 'application/pdf');

function readBody(req, limit = MAX_BYTES + 1024 * 64) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0;
    req.on('data', (c) => { n += c.length; if (n > limit) { reject(Object.assign(new Error('File is too large (15 MB max).'), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks))); req.on('error', reject);
  });
}
const parseJson = (buf) => { try { return JSON.parse(buf.toString() || '{}'); } catch { throw Object.assign(new Error('Invalid JSON.'), { status: 400 }); } };

function parseMultipart(buf, contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || ''); if (!m) return null;
  const sep = Buffer.from('--' + (m[1] || m[2])); let file = null; const fields = {};
  let pos = buf.indexOf(sep);
  while (pos !== -1) {
    const next = buf.indexOf(sep, pos + sep.length); if (next === -1) break;
    const part = buf.subarray(pos + sep.length + 2, next - 2);
    const he = part.indexOf('\r\n\r\n');
    if (he > -1) {
      const head = part.subarray(0, he).toString('utf8'); const fn = /filename="([^"]*)"/i.exec(head);
      const fieldName = /name="([^"]+)"/i.exec(head)?.[1];
      if (fn) {
        const ct = /content-type:\s*([^\r\n]+)/i.exec(head);
        const safeName = path.basename(fn[1] || 'upload').replace(/[^\w.\- ()]/g, '_').slice(0, 120);
        if (!file) file = { name: safeName || 'upload.pdf', mimetype: ct ? ct[1].trim() : '', buffer: part.subarray(he + 4) };
      } else if (fieldName && fieldName === 'revision_of') fields.revision_of = part.subarray(he + 4).toString('utf8').trim().slice(0, 80);
    }
    pos = next;
  }
  return file ? { ...file, ...fields } : null;
}

function startJob(file, st = store) {
  const id = 'job_' + crypto.randomBytes(4).toString('hex');
  const job = { events: [], subs: new Set(), done: false };
  jobs.set(id, job);
  if (jobs.size > 200) jobs.delete(jobs.keys().next().value);
  const push = (e) => { job.events.push(e); for (const r of job.subs) r.write(`data: ${JSON.stringify(e)}\n\n`); };
  push({ type: 'queued', name: file.name });
  queue = queue.then(async () => {
    try { const run = await processInvoice({ file, revisionOf: file.revision_of || null, store: st, model, onEvent: push, config: st.settings() }); push({ type: 'end', run_id: run.id }); }
    catch (e) { push({ type: 'fatal', message: sanitizeUserError(e) }); }
    job.done = true; for (const r of job.subs) r.end(); job.subs.clear();
  });
  return id;
}

async function handle(req, res) {
  applyCors(req, res, CORS_ORIGINS);
  const url = new URL(req.url, 'http://localhost'); const p = url.pathname; const m = req.method;
  try {
    if (m === 'OPTIONS') { res.writeHead(204, headers()); return res.end(); }
    if (m === 'GET' && (p === '/' || p === '/index.html')) { res.writeHead(200, headers({ 'content-type': mime['.html'], 'cache-control': 'no-store' })); return res.end(fs.readFileSync(path.join(ROOT, 'public', 'index.html'))); }
    if (m === 'GET' && p === '/config.js') { res.writeHead(200, headers({ 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store' })); return res.end(fs.readFileSync(path.join(ROOT, 'public', 'config.js'))); }
    if (m === 'GET' && p.startsWith('/samples/')) {
      const base = path.basename(p);
      if (!manifest.some((s) => s.file === base)) return json(res, 404, { error: 'Sample not found.' });
      const f = path.join(ROOT, 'samples', base);
      res.writeHead(200, headers({ 'content-type': mime[path.extname(f)] || 'application/octet-stream', ...(CORS_ORIGINS.length ? { 'cross-origin-resource-policy': 'cross-origin' } : {}) })); return res.end(fs.readFileSync(f));
    }
    if (m === 'GET' && p === '/api/health') return json(res, 200, { ok: true, engine: engine(), model: model ? process.env.OPENAI_MODEL || 'gpt-4o-mini' : null, db: DB_DRIVER, uptime_s: Math.floor(process.uptime()), locked: !!ADMIN_KEY, cors: CORS_ORIGINS.length > 0 });
    if (m === 'GET' && p === '/api/config') {
      const consumed = store.context().consumed;
      const vendorNames = new Map(store.vendors.map((vendor) => [vendor.id, vendor.name]));
      return json(res, 200, {
        engine: engine(), rules: store.settings(), locked: !!ADMIN_KEY, changes: store.changes(15), learned: store.rules(), tour, data_source: store.dataSource(),
        samples: manifest.map((s) => ({ file: s.file, name: s.name, contains: s.contains, tests: s.tests, after: s.after, setup: s.setup || [], expect: s.expect, headline: !!s.headline })),
        vendors: store.vendors.map((v) => ({ id: v.id, name: v.name, aliases: v.aliases || [], approved: v.approved, active: v.active !== false, bank_last4: v.bank_last4, payment_terms: v.payment_terms })),
        purchase_orders: store.purchaseOrders.map((po) => ({ po: po.po, vendor_id: po.vendor_id, vendor_name: vendorNames.get(po.vendor_id) || null, amount: po.amount, currency: po.currency, status: po.status, remaining: po.amount - (consumed[po.po] || 0), description: po.description })),
      });
    }
    if (m === 'POST' && p === '/api/process') {
      if (!perIpLimit.allow(clientIp(req, trustProxy))) return json(res, 429, { error: 'Too many requests. Please wait a few seconds.' });
      if (!globalHourlyLimit.allow('all')) return json(res, 429, { error: 'This demo has reached its hourly limit. Please try again later.' });
      if (Number(req.headers['content-length'] || 0) > MAX_BYTES + 64 * 1024) {
        res.on('finish', () => req.destroy());
        return json(res, 413, { error: 'File is too large (15 MB max).' });
      }
      const ct = req.headers['content-type'] || ''; let file, sbBody, demoSandbox = null;
      if (ct.includes('application/json')) {
        const b = parseJson(await readBody(req, 32 * 1024)); sbBody = b; const s = manifest.find((x) => x.file === b.sample);
        if (!s) return json(res, 400, { error: 'Unknown sample.' });
        file = { name: s.file, buffer: fs.readFileSync(path.join(ROOT, 'samples', s.file)), mimetype: guessMime(s.file) };
      } else {
        file = parseMultipart(await readBody(req), ct);
        if (!file || !file.buffer.length) return json(res, 400, { error: 'No file received. Choose a PDF, PNG or JPG.' });
        if (!/\.(pdf|png|jpe?g|webp)$/i.test(file.name) && !/pdf|image\//.test(file.mimetype)) return json(res, 400, { error: 'Unsupported file type. Upload a PDF, PNG or JPG.' });
        if (!file.mimetype || file.mimetype === 'application/octet-stream') file.mimetype = guessMime(file.name);
      }
      if (file.revision_of) {
        const original = store.get(file.revision_of);
        if (!canRevise(original) || ['approved'].includes(effectiveStatus(original))) {
          return json(res, 400, { error: 'A correction must reference an active, non-approved invoice case. Superseded or approved cases cannot be revised.' });
        }
      }
      let st = store;
      if (ct.includes('application/json')) {
        const requested = parseJson(Buffer.from(JSON.stringify(sbBody || {}))).sandbox;
        demoSandbox = requested || ('demo_' + crypto.randomBytes(4).toString('hex'));
        if (!SB_ID.test(demoSandbox)) return json(res, 400, { error: 'Bad demo sandbox id.' });
        st = sandboxes.get(demoSandbox) || newSandbox(demoSandbox);
      }
      return json(res, 202, { job: startJob(file, st), ...(demoSandbox ? { sandbox: demoSandbox } : {}) });
    }
    if (m === 'GET' && p === '/api/admin-check') return isAdmin(req) ? json(res, 200, { ok: true }) : json(res, 401, { error: 'Wrong admin key.' });
    let g;
    if ((m === 'POST' && ['/api/vendors','/api/purchase-orders','/api/import','/api/restore'].includes(p)) || (m === 'DELETE' && /^\/api\/(vendors|purchase-orders)\//.test(p))) return json(res, 405, { error: 'Vendor and purchase-order data are read-only in the dashboard. Configure the files and run npm run import-data on the server.' });
    const writes = (m === 'POST' && (['/api/reset', '/api/settings'].includes(p) || /^\/api\/runs\/run_[a-f0-9]{8}\/(teach|override|recheck)$/.test(p)))
      || (m === 'DELETE' && /^\/api\/rules\//.test(p));
    if (writes && !isAdmin(req)) return json(res, 401, { error: 'Editing is locked. Unlock with the admin key.' });
    if (m === 'GET' && (g = /^\/api\/jobs\/(job_[a-f0-9]{8})\/events$/.exec(p))) {
      const job = jobs.get(g[1]); if (!job) return json(res, 404, { error: 'Unknown job.' });
      res.writeHead(200, headers({ 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform', 'x-accel-buffering': 'no', connection: 'keep-alive' }));
      for (const e of job.events) res.write(`data: ${JSON.stringify(e)}\n\n`);
      if (job.done) return res.end();
      job.subs.add(res);
      const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* closed */ } }, 15000);
      req.on('close', () => { clearInterval(ping); job.subs.delete(res); }); return;
    }
    const hasSandbox = url.searchParams.has('sandbox'), sbq = url.searchParams.get('sandbox');
    if (hasSandbox && (!SB_ID.test(sbq || '') || !sandboxes.has(sbq))) return json(res, 404, { error: 'Demo run storage is no longer available.' });
    const st = hasSandbox ? sandboxes.get(sbq) : store;
    if (m === 'GET' && p === '/api/runs') return json(res, 200, store.list(200));
    if (m === 'GET' && p === '/api/business') return json(res, 200, store.business());
    if (m === 'POST' && p === '/api/replay') { const b = parseJson(await readBody(req, 4 * 1024)); const o = {}; for (const k of ['toleranceAutoPct', 'reviewBandPct']) if (b[k] != null && b[k] !== '' && Number.isFinite(Number(b[k]))) o[k] = Number(b[k]); return json(res, 200, replay(store, o)); }
    if (m === 'POST' && p === '/api/settings') { try { const n = store.setSettings(parseJson(await readBody(req, 4 * 1024))); return json(res, 200, { settings: n, replay: replay(store) }); } catch (e) { return json(res, 400, { error: e.code === 'VALIDATION' ? e.message : sanitizeUserError(e) }); } }
    if (m === 'DELETE' && (g = /^\/api\/rules\/(rule_[a-f0-9]{6})$/.exec(p))) return json(res, 200, { ok: store.removeRule(g[1]) });
    if (m === 'GET' && p === '/api/export.csv') {
      const rows = store.exportRows(), cols = rows.length ? Object.keys(rows[0]) : ['run_id'];
      const cell = (v) => { let s = String(v ?? ''); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
      res.writeHead(200, headers({ 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="invoicedesk-decisions.csv"', 'cache-control': 'no-store' }));
      return res.end([cols.join(','), ...rows.map((r) => cols.map((c) => cell(r[c])).join(','))].join('\n'));
    }
    if (m === 'GET' && (g = /^\/api\/runs\/(run_[a-f0-9]{8})\/file$/.exec(p))) {
      const f = st.getFile(g[1]); if (!f) return json(res, 404, { error: 'The original document is not stored for this run.' });
      const ok = ['application/pdf', 'image/png', 'image/jpeg', 'image/webp'].includes(f.mime);
      const origins = CORS_ORIGINS.includes('*') ? ['*'] : CORS_ORIGINS;
      const ancestors = ["'self'", ...origins].join(' ');
      res.writeHead(200, headers({ 'content-type': ok ? f.mime : 'application/octet-stream', 'content-disposition': `${ok ? 'inline' : 'attachment'}; filename="${f.name.replace(/[^\w.\- ]/g, '_')}"`, 'content-security-policy': `frame-ancestors ${ancestors}`, ...(CORS_ORIGINS.length ? { 'cross-origin-resource-policy': 'cross-origin' } : {}), 'cache-control': 'no-store' }, { frame: false })); return res.end(f.data);
    }
    if (m === 'POST' && (g = /^\/api\/runs\/(run_[a-f0-9]{8})\/teach$/.exec(p))) {
      const b = parseJson(await readBody(req, 4 * 1024)), r = store.get(g[1]); if (!r) return json(res, 404, { error: 'Run not found.' });
      const note = String(b.note || '').trim().slice(0, 300); if (note.length < 3) return json(res, 400, { error: 'Add a short note saying how it was verified.' });
      const checks = r.checks || [], x = r.extracted || {}, mt = r.matched || {};
      if (!['needs_review', 'needs_info'].includes(r.decision_status)) return json(res, 400, { error: 'Only invoices waiting for a person can be used to teach a rule.' });
      let rule;
      if (b.kind === 'bank_verified') {
        const c = checks.find((k) => k.id === 'bank' && k.outcome === 'review'); if (!c || !mt.vendor_id || !x.bank_account_last4) return json(res, 400, { error: 'This invoice has no bank change to verify.' });
        rule = { type: 'bank_verified', vendor_id: mt.vendor_id, vendor_name: mt.vendor_name, bank_last4: x.bank_account_last4, note, source_run: r.id, summary: `${mt.vendor_name}: bank account ending ${x.bank_account_last4} is verified` };
      } else if (b.kind === 'po_overage') {
        const c = checks.find((k) => k.id === 'amount' && k.outcome === 'review' && k.variance > 0); if (!c || !mt.po) return json(res, 400, { error: 'This invoice is not over a PO balance.' });
        const max = Math.ceil(c.variance); rule = { type: 'po_overage', po: mt.po, max_over: max, note, source_run: r.id, summary: `${mt.po}: invoices up to ${max} over the remaining balance are accepted` };
      } else return json(res, 400, { error: 'Unknown rule type. Injected text and other fraud signals can never be taught away.' });
      const saved = store.addRule(rule); return json(res, 200, { rule: saved, replay: replay(store) });
    }
    if (m === 'GET' && p === '/api/stats') return json(res, 200, store.stats());
    if (m === 'GET' && (g = /^\/api\/runs\/(run_[a-f0-9]{8})$/.exec(p))) { const r = st.get(g[1]); if (!r) return json(res, 404, { error: 'Run not found.' }); const ev = evidence(r.extracted, r.source && r.source.text); return json(res, 200, { ...r, source: { ...(r.source || {}), text: undefined }, evidence: ev, has_file: !!st.getFile(r.id) }); }
    if (m === 'POST' && (g = /^\/api\/runs\/(run_[a-f0-9]{8})\/recheck$/.exec(p))) {
      const b = parseJson(await readBody(req, 16 * 1024));
      try {
        const r = store.recheck(g[1], { replacementPo: String(b.replacement_po || '').slice(0, 30), note: String(b.note || '').slice(0, 500), reviewer: String(b.reviewer || 'AP reviewer').slice(0, 60) });
        return r ? json(res, 200, r) : json(res, 404, { error: 'Run not found.' });
      } catch (e) { return json(res, 400, { error: sanitizeUserError(e) }); }
    }
    if (m === 'POST' && (g = /^\/api\/runs\/(run_[a-f0-9]{8})\/override$/.exec(p))) {
      const b = parseJson(await readBody(req, 16 * 1024));
      try {
        const actor = ADMIN_KEY ? { actor_id: 'shared-admin-key', actor_type: 'shared_credential' } : { actor_id: null, actor_type: 'unattributed' };
        const r = store.override(g[1], b.status, String(b.note || '').slice(0, 500), String(b.reviewer || 'AP reviewer').slice(0, 60), b.verification || null, actor, b.review_evidence || {});
        return r ? json(res, 200, r) : json(res, 404, { error: 'Run not found.' });
      }
      catch (e) { return json(res, 400, { error: sanitizeUserError(e) }); }
    }
    if (m === 'POST' && p === '/api/reset') { store.reset(); return json(res, 200, { ok: true }); }
    return json(res, 404, { error: 'Not found' });
  } catch (e) { return json(res, e.status || 500, { error: e.status ? e.message : sanitizeUserError(e) }); }
}

const port = Number(process.env.PORT) || 3000;
const server = http.createServer(handle);
if (require.main === module) server.listen(port, () => console.log(`InvoiceDesk running at http://localhost:${port} (reader: ${engine()}, database: ${DB_DRIVER}${modelError ? ', model warning: ' + modelError : ''})`));
process.on('unhandledRejection', (e) => console.error('Unhandled:', e && e.message));
module.exports = { server, handle, store };
