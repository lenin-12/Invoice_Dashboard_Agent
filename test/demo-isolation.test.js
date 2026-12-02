const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');

(async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'invoicedesk-demo-isolation-'));
  process.env.DB_FILE = path.join(temp, 'main.sqlite');
  process.env.TURSO_DATABASE_URL = '';
  process.env.TURSO_AUTH_TOKEN = '';
  process.env.EXTRACTOR = 'offline';
  process.env.OPENAI_API_KEY = '';
  process.env.PACE_MS = '0';
  process.env.RATE_LIMIT_PER_MIN = '100';

  const { handle, store } = require('../src/server');
  const manifest = require('../samples/manifest.json');
  const tour = require('../samples/tour.json');

  function call(handle, method, url, body = null, headers = {}) {
    const input = body == null ? [] : [Buffer.isBuffer(body) ? body : Buffer.from(body)];
    const req = Readable.from(input);
    Object.assign(req, { method, url, headers, socket: { remoteAddress: '127.0.0.1' } });
    return new Promise((resolve, reject) => {
      const chunks = [];
      let resolved = false;
      const response = {
        writeHead(status, responseHeaders) { this.statusCode = status; this.headers = responseHeaders; },
        write(chunk) { chunks.push(Buffer.from(chunk)); return true; },
        end(chunk) {
          if (chunk) chunks.push(Buffer.from(chunk));
          if (!resolved) {
            resolved = true;
            resolve({ status: this.statusCode, headers: this.headers, body: Buffer.concat(chunks) });
            setImmediate(() => req.emit('close'));
          }
        },
      };
      Promise.resolve(handle(req, response)).then(() => {
        if (response.statusCode !== 200 || response.headers?.['content-type'] !== 'text/event-stream') response.end();
      }).catch(reject);
    });
  }

  async function runSample(sample, sandboxOption) {
    const options = typeof sandboxOption === 'string' ? { sandbox: sandboxOption } : (sandboxOption || {});
    const sandbox = options.sandbox;
    const response = await call(handle, 'POST', '/api/process', JSON.stringify({ sample: sample.file, ...(sandbox ? { sandbox } : {}) }), { 'content-type': 'application/json' });
    const started = JSON.parse(response.body.toString());
    assert.equal(response.status, 202, response.body.toString());
    const sandboxId = sandbox || started.sandbox;
    assert.match(sandboxId, /^(?:tour|demo)_[a-f0-9]{8}$/);
    const eventsResponse = await call(handle, 'GET', `/api/jobs/${started.job}/events`);
    const eventsText = eventsResponse.body.toString();
    const events = eventsText.split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)));
    const runId = events.findLast((event) => event.type === 'end')?.run_id;
    assert.ok(runId, eventsText);
    const runResponse = await call(handle, 'GET', `/api/runs/${runId}?sandbox=${sandboxId}`);
    const run = JSON.parse(runResponse.body.toString());
    assert.equal(runResponse.status, 200, JSON.stringify(run));
    return { sandbox: sandboxId, run };
  }

  try {
    assert.equal(store.list().length, 0, 'opening the isolated test server creates no main invoice runs');
    assert.deepEqual(store.context().consumed, {});
    const configResponse = await call(handle, 'GET', '/api/config');
    const configuredSamples = JSON.parse(configResponse.body.toString()).samples;
    assert.deepEqual(configuredSamples.find((sample) => sample.file === '03_bluepeak_overbill.pdf').setup, ['02_bluepeak_instalment1.pdf']);
    assert.deepEqual(configuredSamples.find((sample) => sample.file === '05_northwind_resend.pdf').setup, ['01_northwind_clean.pdf']);

    // A sample request that omits an ID is still isolated by the backend.
    const isolatedDefault = await runSample(manifest[0]);
    assert.equal(isolatedDefault.run.decision_status, 'approved');
    assert.equal(store.list().length, 0, 'sample picker request does not write to main history');
    assert.deepEqual(store.context().consumed, {}, 'sample picker does not change main PO balances');

    // The complete 12-sample picker sequence shares only its own demo store.
    const pickerSandbox = 'demo_abcdef01';
    const pickerRuns = [];
    for (const sample of manifest) {
      const result = await runSample(sample, pickerSandbox);
      pickerRuns.push(result.run);
      assert.equal(result.run.decision_status, sample.expect, sample.file);
    }
    assert.equal(pickerRuns[2].decision_status, 'needs_review', 'Bluepeak overage sees instalment setup in the demo store');
    assert.equal(pickerRuns[4].decision_status, 'rejected', 'Northwind resend sees the clean invoice setup in the demo store');
    assert.equal(store.list().length, 0);
    assert.deepEqual(store.context().consumed, {});

    // A standalone picker case runs its declared prerequisite in that same isolated store.
    const standalone = 'demo_abcdef02';
    for (const setupFile of manifest[2].setup) await runSample(manifest.find((sample) => sample.file === setupFile), standalone);
    const overage = await runSample(manifest[2], standalone);
    assert.equal(overage.run.decision_status, 'needs_review');
    assert.match(overage.run.checks.find((check) => check.id === 'amount').detail, /75,000/);

    const standaloneDuplicate = 'demo_abcdef04';
    for (const setupFile of manifest[4].setup) await runSample(manifest.find((sample) => sample.file === setupFile), standaloneDuplicate);
    const duplicate = await runSample(manifest[4], standaloneDuplicate);
    assert.equal(duplicate.run.decision_status, 'rejected', 'standalone duplicate sees its clean-invoice setup');
    assert.match(duplicate.run.checks.find((check) => check.id === 'duplicate').detail, /approved version/i);

    // The 4-case tour uses its own store and includes its two setup submissions.
    const tourSandbox = 'tour_abcdef03';
    const tourRuns = [];
    for (const step of tour) {
      const result = await runSample(manifest.find((sample) => sample.file === step.file), { sandbox: tourSandbox, skipSetup: true });
      tourRuns.push({ step, run: result.run });
    }
    const cases = tourRuns.filter(({ step }) => !step.setup);
    assert.equal(cases.length, 4);
    assert.deepEqual(cases.map(({ run }) => run.decision_status), ['needs_review', 'needs_review', 'rejected', 'needs_review']);
    assert.equal(store.list().length, 0, 'tour and setup history never enter main History');
    assert.deepEqual(store.context().consumed, {}, 'tour payments never change main PO balances');

    // Only a multipart manual upload is persisted in the main store.
    const clean = manifest[0];
    const pdf = fs.readFileSync(path.join(__dirname, '..', 'samples', clean.file));
    const boundary = '----InvoiceDeskIsolationTestBoundary';
    const multipart = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="manual-clean.pdf"\r\nContent-Type: application/pdf\r\n\r\n`),
      pdf,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const uploadResponse = await call(handle, 'POST', '/api/process', multipart, { 'content-type': `multipart/form-data; boundary=${boundary}` });
    const uploadStart = JSON.parse(uploadResponse.body.toString());
    assert.equal(uploadResponse.status, 202, uploadResponse.body.toString());
    const uploadEvents = (await call(handle, 'GET', `/api/jobs/${uploadStart.job}/events`)).body.toString();
    const uploadRunId = uploadEvents.split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6))).findLast((event) => event.type === 'end')?.run_id;
    assert.ok(uploadRunId, uploadEvents);
    assert.equal(store.list().length, 1, 'the manual upload creates exactly one main run');
    assert.equal(store.get(uploadRunId).decision_status, 'approved');
    assert.equal(store.context().consumed['PO-4501'], 12420, 'only the manual upload consumes main PO balance');
    console.log('PASS  all 12 samples and 4-case tour retain setup/history in isolated stores; only a manual upload writes main history and PO consumption');
  } finally {
    store.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
