// Smoke test against a RUNNING server on a FRESH database:  npm start  (then, in another terminal)  npm run smoke
const fs = require('fs'), path = require('path');
const m = require('../samples/manifest.json');
const B = process.env.BASE || 'http://localhost:3000';
const events = async (job) => (await (await fetch(`${B}/api/jobs/${job}/events`)).text()).split('\n\n').filter(Boolean).map((l) => JSON.parse(l.slice(6)));
(async () => {
  let ok = 0;
  for (const s of m) {
    let response = await fetch(`${B}/api/process`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sample: s.file }) });
    if (response.status === 429 && /Too many requests/.test((await response.clone().json()).error || '')) {
      console.log('Per-client demo limit reached; waiting one minute before continuing.');
      await new Promise((resolve) => setTimeout(resolve, 61_000));
      response = await fetch(`${B}/api/process`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sample: s.file }) });
    }
    const { job } = await response.json();
    if (!response.ok) throw new Error(`Could not start ${s.file}: ${response.status}`);
    const end = (await events(job)).find((e) => e.type === 'end' || e.type === 'fatal');
    const run = await (await fetch(`${B}/api/runs/${end.run_id}`)).json();
    const good = run.decision_status === s.expect; if (good) ok++;
    console.log(good ? 'PASS' : 'FAIL', s.file.padEnd(28), run.decision_status.padEnd(13), 'expected', s.expect);
  }
  console.log(`\n${ok}/${m.length} decisions as expected`);
  const up = async (name, buf, type) => { const fd = new FormData(); fd.append('file', new Blob([buf], { type }), name); const r = await fetch(`${B}/api/process`, { method: 'POST', body: fd }); return [r.status, await r.json()]; };
  let [c, j] = await up('blank_scan.pdf', fs.readFileSync(path.join(__dirname, '..', 'test', 'fixtures', 'blank_scan.pdf')), 'application/pdf');
  console.log('scanned-PDF upload:', c, (await events(j.job)).some((e) => e.type === 'end') ? 'handled gracefully' : 'NOT handled');
  [c, j] = await up('x.exe', Buffer.from('MZ'), 'application/octet-stream'); console.log('bad file type:', c, j.error);
  process.exit(ok === m.length ? 0 : 1);
})().catch((e) => { console.error(e.message); process.exit(1); });
