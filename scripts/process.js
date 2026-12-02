// Process one file from the command line and watch the stages: node scripts/process.js samples/01_northwind_clean.pdf
require('dotenv').config();
const fs = require('fs'), path = require('path');
const { processInvoice } = require('../src/pipeline');
const { openStore } = require('../src/store');
const { createModel } = require('../src/extract');
(async () => {
  const f = process.argv[2]; if (!f) { console.error('Usage: node scripts/process.js <invoice.pdf|png|jpg>'); process.exit(1); }
  const store = openStore();
  const run = await processInvoice({ file: { name: path.basename(f), buffer: fs.readFileSync(f), mimetype: f.match(/\.png$/i) ? 'image/png' : f.match(/\.jpe?g$/i) ? 'image/jpeg' : 'application/pdf' }, store, model: createModel(),
    onEvent: (e) => { if (e.type === 'stage' && e.status !== 'running') console.log(`[${e.status.padEnd(4)}] ${e.title}: ${e.summary || ''}`); } });
  console.log(`\nDECISION: ${run.decision.status.toUpperCase()}\n${run.decision.headline}\n${run.explanation}\nNext: ${run.decision.actions.join(' ')}`);
  if (run.decision.vendor_message) console.log(`\n--- message to vendor ---\n${run.decision.vendor_message}`);
})().catch((e) => { console.error(e.message); process.exit(1); });
