// End-to-end test of the real pipeline with the REAL LangChain ChatOpenAI class pointed at a fake OpenAI endpoint:
// checks what is sent for text PDFs and scanned images, that structured output is parsed, and that the full demo
// sequence (extract -> rules -> store) reproduces the expected decisions. No API key or network needed.
const assert = require('assert');
const fs = require('fs'), path = require('path');
const { ChatOpenAI } = require('@langchain/openai');
const { processInvoice } = require('../src/pipeline');
const { openStore } = require('../src/store');
const { readSource, InvoiceSchema } = require('../src/extract');
const { replay } = require('../src/replay');
const root = path.join(__dirname, '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'samples', 'manifest.json'), 'utf8'));
const byLongestNumber = [...manifest].filter((s) => s.truth.invoice_number).sort((a, b) => b.truth.invoice_number.length - a.truth.invoice_number.length);
let n = 0; const ok = (m) => { n++; console.log('PASS  ' + m); };

function fakeOpenAI() {
  const calls = [];
  const fetch = async (url, init) => {
    const body = JSON.parse(init.body); calls.push(body);
    const raw = init.body;
    const isImage = raw.includes('image_url');
    const sample = isImage ? manifest.find((s) => s.file.endsWith('.png')) : byLongestNumber.find((s) => raw.includes(s.truth.invoice_number));
    const structured = !!(body.response_format && body.response_format.type === 'json_schema') || !!body.tools;
    let message;
    if (!structured) message = { role: 'assistant', content: 'This is a plain-English explanation.' };
    else {
      const truth = { ...sample.truth, notes: null, suspicious_text: null, field_confidence: null, line_items: [], confidence: isImage ? 0.55 : 0.96, uncertain_fields: isImage ? ['invoice_number'] : [] };
      message = body.tools
        ? { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: body.tools[0].function.name, arguments: JSON.stringify(truth) } }] }
        : { role: 'assistant', content: JSON.stringify(truth) };
    }
    return new Response(JSON.stringify({ id: 'x', object: 'chat.completion', created: 1, model: body.model, choices: [{ index: 0, message, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return { calls, model: new ChatOpenAI({ model: 'gpt-4o-mini', apiKey: 'dummy-test-key', maxRetries: 0, configuration: { fetch } }) };
}
const fileOf = (name) => ({ name, buffer: fs.readFileSync(path.join(root, 'samples', name)), mimetype: name.endsWith('.png') ? 'image/png' : 'application/pdf' });
function imagePdf(pageCount = 1) {
  const canvas = require('@napi-rs/canvas').createCanvas(20, 20), jpeg = canvas.toBuffer('image/jpeg');
  const objects = [null, Buffer.from('<< /Type /Catalog /Pages 2 0 R >>'), Buffer.from(`<< /Type /Pages /Kids [${Array.from({length:pageCount},(_,i)=>`${3+i*3} 0 R`).join(' ')}] /Count ${pageCount} >>`)];
  for (let i=0;i<pageCount;i++) { const n=3+i*3; objects[n]=Buffer.from(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 20 20] /Resources << /XObject << /Im0 ${n+1} 0 R >> >> /Contents ${n+2} 0 R >>`); objects[n+1]=Buffer.concat([Buffer.from(`<< /Type /XObject /Subtype /Image /Width 20 /Height 20 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`),jpeg,Buffer.from('\nendstream')]); const stream=Buffer.from('q 20 0 0 20 0 0 cm /Im0 Do Q'); objects[n+2]=Buffer.concat([Buffer.from(`<< /Length ${stream.length} >>\nstream\n`),stream,Buffer.from('\nendstream')]); }
  const chunks=[Buffer.from('%PDF-1.4\n')], offsets=[0]; let pos=chunks[0].length;
  for(let i=1;i<objects.length;i++){offsets[i]=pos;const b=Buffer.concat([Buffer.from(`${i} 0 obj\n`),objects[i],Buffer.from('\nendobj\n')]);chunks.push(b);pos+=b.length;}
  const xref=pos;chunks.push(Buffer.from(`xref\n0 ${objects.length}\n0000000000 65535 f \n${offsets.slice(1).map((o)=>String(o).padStart(10,'0')+' 00000 n \n').join('')}trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`));return Buffer.concat(chunks);
}

(async () => {
  // ---- reading documents ----
  let s = await readSource(fileOf('01_northwind_clean.pdf'));
  assert.strictEqual(s.kind, 'text'); assert.ok(s.text.includes('INV-88213') && s.text.includes('12,420.00'));
  s = await readSource(fileOf('04_meridian_scanned.png')); assert.strictEqual(s.kind, 'image'); assert.strictEqual(s.mime, 'image/png');
  await assert.rejects(() => readSource({ name: 'blank_scan.pdf', buffer: fs.readFileSync(path.join(__dirname, 'fixtures', 'blank_scan.pdf')), mimetype: 'application/pdf' }), (e) => e.code === 'SCANNED_PDF');
  const scanFile={name:'scan-only.pdf',buffer:imagePdf(),mimetype:'application/pdf'};
  const scanPdfSource=await readSource({...scanFile,visionAvailable:true}); assert.strictEqual(scanPdfSource.kind,'scan_pdf'); assert.deepStrictEqual(scanPdfSource.pages_read,[1]); assert.strictEqual(scanPdfSource.images.length,1);
  await assert.rejects(()=>readSource({...scanFile,visionAvailable:false}),(e)=>e.code==='SCANNED_PDF');
  await assert.rejects(()=>readSource({...scanFile,buffer:imagePdf(6),visionAvailable:true}),(e)=>e.code==='SCAN_PAGE_LIMIT');
  await assert.rejects(() => readSource({ name: 'notes.docx', buffer: Buffer.from('x'), mimetype: 'application/msword' }), (e) => e.code === 'UNSUPPORTED');
  ok('text PDFs are read as text, standalone images and scan-only PDF pages reach vision, and unavailable/over-limit scans are held');

  const scanStore=openStore(':memory:');
  const scanRun=await processInvoice({file:scanFile,store:scanStore,model:{},paceMs:0,extractor:async(_model,source)=>{assert.strictEqual(source.kind,'scan_pdf');assert.deepStrictEqual(source.pages_read,[1]);return {...manifest[0].truth};}});
  assert.deepStrictEqual(scanRun.source.pages_read,[1]); assert.strictEqual(scanStore.get(scanRun.id).source.pages_read[0],1);
  const scanVision=fakeOpenAI(); const visionPdfRun=await processInvoice({file:scanFile,store:openStore(':memory:'),model:scanVision.model,paceMs:0});
  const visionContent=scanVision.calls[0].messages[1].content; assert.ok(visionContent.some(p=>p.type==='image_url')); assert.ok(visionContent[0].text.includes('Pages supplied: 1'));
  const limitedRun=await processInvoice({file:{...scanFile,buffer:imagePdf(6)},store:openStore(':memory:'),model:{},paceMs:0}); assert.strictEqual(limitedRun.decision.status,'needs_review'); assert.ok(/limit is 5/.test(limitedRun.decision.reasons.join(' ')));
  ok('mocked vision receives rendered scanned-PDF pages with page numbers; the audit records pages and over-limit PDFs cannot be approved');

  // ---- what we send to the model ----
  const f = fakeOpenAI();
  const store0 = openStore(':memory:');
  const r0 = await processInvoice({ file: fileOf('01_northwind_clean.pdf'), store: store0, model: f.model, paceMs: 0 });
  const req = f.calls[0];
  assert.strictEqual(req.messages[0].role, 'system'); assert.ok(/NEVER guess/.test(req.messages[0].content));
  for (const requirement of [/untrusted evidence/i, /never default to USD/i, /never infer a PO number/i, /never infer.*bank verification/i, /amount already paid/i, /conflict/i, /do not approve/i]) assert.ok(requirement.test(req.messages[0].content), `extractor system prompt must include ${requirement}`);
  assert.ok(req.messages[1].content.includes('INV-88213'), 'the invoice text is sent to the model');
  const schemaText = JSON.stringify(req.response_format || req.tools);
  for (const k of Object.keys(InvoiceSchema.shape)) assert.ok(schemaText.includes(k), `the schema sent to OpenAI includes ${k}`);
  assert.strictEqual(r0.decision.status, 'approved');
  ok('real ChatOpenAI: system rules + invoice text + the full structured-output schema are sent, and the reply is parsed');

  const f2 = fakeOpenAI();
  await processInvoice({ file: fileOf('04_meridian_scanned.png'), store: openStore(':memory:'), model: f2.model, paceMs: 0 });
  const content = f2.calls[0].messages[1].content;
  assert.ok(Array.isArray(content) && content.some((p) => p.type === 'image_url' && /^data:image\/png;base64,/.test(p.image_url.url)));
  ok('a scanned image is sent to the model as an image, not as text');

  // ---- the full demo sequence through the real pipeline ----
  const store = openStore(':memory:'); const fm = fakeOpenAI();
  const stagesSeen = [];
  for (const sample of manifest) {
    const events = [];
    const run = await processInvoice({ file: fileOf(sample.file), store, model: fm.model, paceMs: 0, onEvent: (e) => events.push(e) });
    assert.strictEqual(run.decision.status, sample.expect, `${sample.file}: expected ${sample.expect}, got ${run.decision.status}`);
    stagesSeen.push(events.filter((e) => e.type === 'stage' && e.status === 'running').map((e) => e.stage));
    assert.strictEqual(events[events.length - 1].type, 'result');
    assert.ok(run.explanation && run.trace.length >= 6, 'every run has an explanation and a recorded trace');
  }
  ok(`all ${manifest.length} sample invoices go through extraction, rules and storage and end with the expected decision`);
  assert.deepStrictEqual(stagesSeen[0], ['ingest', 'extract', 'validate', 'vendor', 'duplicates', 'po_match', 'amounts', 'decision', 'explain', 'save']);
  ok('stages are announced in order, so the live view can show each one as it starts');

  const stats = store.stats(); assert.strictEqual(stats.total_runs, manifest.length);
  const expectedCounts = Object.fromEntries(['approved', 'rejected', 'needs_review', 'needs_info'].map((status) => [status, manifest.filter((s) => s.expect === status).length]));
  for (const [status, count] of Object.entries(expectedCounts)) assert.strictEqual(stats.by_decision[status].n, count);
  ok('dashboard statistics match the sample manifest');

  // ---- failures become recorded outcomes, not crashes ----
  const st = openStore(':memory:');
  const bad = await processInvoice({ file: { name: 'blank_scan.pdf', buffer: fs.readFileSync(path.join(__dirname, 'fixtures', 'blank_scan.pdf')), mimetype: 'application/pdf' }, store: st, model: null, paceMs: 0 });
  assert.strictEqual(bad.decision.status, 'needs_info'); assert.strictEqual(st.list().length, 1);
  const boom = await processInvoice({ file: fileOf('01_northwind_clean.pdf'), store: st, model: {}, paceMs: 0, extractor: async () => { throw new Error('API down'); } });
  assert.strictEqual(boom.decision.status, 'needs_review'); assert.ok(/API down/.test(boom.decision.reasons[0]));
  ok('an unreadable scan or a model outage ends as a recorded "needs a person" outcome with the reason, never a crash');
  const engineStore = openStore(':memory:');
  const engineFailure = await processInvoice({ file: fileOf('01_northwind_clean.pdf'), store: engineStore, paceMs: 0, extractor: async () => ({ vendor_name: 'Northwind Industrial Supply Inc.', invoice_number: 'A-1', invoice_date: '2026-11-01', total: 100, po_reference: null, line_items: 5, confidence: 0.9 }) });
  assert.strictEqual(engineFailure.decision.status, 'needs_review'); assert.strictEqual(engineFailure.checks.length, 1); assert.strictEqual(engineFailure.checks[0].id, 'engine'); assert.strictEqual(engineStore.list().length, 1);
  ok('a rules engine error is sanitized and saved as a needs-review run');
  const oldAiTimeout = process.env.AI_TIMEOUT_MS, oldExplainTimeout = process.env.EXPLAIN_TIMEOUT_MS;
  process.env.AI_TIMEOUT_MS = '400'; process.env.EXPLAIN_TIMEOUT_MS = '400';
  const hangingModel = { withStructuredOutput: () => ({ invoke: () => new Promise(() => {}) }), invoke: () => new Promise(() => {}) };
  const timeoutStore = openStore(':memory:'); const started = Date.now();
  const timeoutRun = await processInvoice({ file: fileOf('01_northwind_clean.pdf'), store: timeoutStore, model: hangingModel, paceMs: 0 });
  const elapsed = Date.now() - started;
  if (oldAiTimeout === undefined) delete process.env.AI_TIMEOUT_MS; else process.env.AI_TIMEOUT_MS = oldAiTimeout;
  if (oldExplainTimeout === undefined) delete process.env.EXPLAIN_TIMEOUT_MS; else process.env.EXPLAIN_TIMEOUT_MS = oldExplainTimeout;
  assert.ok(elapsed < 2000, `hanging model took ${elapsed} ms`); assert.strictEqual(timeoutStore.list().length, 1); assert.ok(timeoutRun.decision.status);
  assert.ok(timeoutRun.extracted._fallback); assert.ok(timeoutRun.decision.reasons.some((reason) => /backup reader/i.test(reason)));
  ok('hanging extraction and explanation calls are bounded and still produce a recorded outcome');
  const errorStore = openStore(':memory:');
  const errorModel = { withStructuredOutput: () => ({ invoke: async () => { throw new Error('429 rate limit'); } }), invoke: async () => { throw new Error('429 rate limit'); } };
  const errorRun = await processInvoice({ file: fileOf('01_northwind_clean.pdf'), store: errorStore, model: errorModel, paceMs: 0 });
  assert.strictEqual(errorRun.decision.status, 'needs_review'); assert.ok(errorRun.decision.reasons.some((reason) => /backup reader/i.test(reason))); assert.ok(/timed out or was rate-limited/.test(errorRun.extracted._note));
  ok('AI service errors route backup-reader values to human review with a safe reason');
  const fallbackStore = openStore(':memory:');
  const fallbackRun = await processInvoice({ file: fileOf('01_northwind_clean.pdf'), store: fallbackStore, paceMs: 0, extractor: async () => ({ ...manifest[0].truth, _engine: 'offline', _fallback: true }) });
  assert.strictEqual(fallbackRun.decision.status, 'needs_review');
  const fallbackReplay = replay(fallbackStore);
  assert.strictEqual(fallbackReplay.changed, 0); assert.strictEqual(fallbackReplay.rows[0].changed, false);
  ok('replay preserves the needs-review decision for a stored backup-reader run');
  const scanSource = await readSource(fileOf('04_meridian_scanned.png'));
  const recorded = await require('../src/extract').smartExtract(null, scanSource);
  assert.strictEqual(recorded._recorded, true); assert.ok(/Recorded reading of a bundled sample scan/.test(recorded._note)); assert.strictEqual(recorded._fallback, undefined);
  const aiMarked = await require('../src/extract').smartExtract({ withStructuredOutput: () => ({ invoke: async () => ({ ...manifest[0].truth, _recorded: true }) }) }, { kind: 'text', text: 'sample' });
  assert.ok(/Recorded reading of a bundled sample scan/.test(aiMarked._note));
  const scanEvents = [];
  await processInvoice({ file: fileOf('04_meridian_scanned.png'), store: openStore(':memory:'), model: null, paceMs: 0, onEvent: (event) => scanEvents.push(event) });
  assert.ok(scanEvents.some((event) => event.stage === 'extract' && /Recorded reading of a bundled sample scan/.test(event.summary || '')));
  ok('bundled scan readings are labeled in the reader and the live extraction step');
  console.log(`\n${n} pipeline checks passed`);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
