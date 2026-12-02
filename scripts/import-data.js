const path = require('path');
try { require('dotenv').config(); } catch { /* optional */ }
const { openStore } = require('../src/store');
const { loadConfig, validateTables } = require('../src/master-data');

let store;
try {
  const config = loadConfig();
  if (!config.configured) throw new Error(`No data-source config found. Copy config/data-sources.example.json to config/data-sources.json and set both private file paths.`);
  const validated = validateTables(config); // validate both files completely before touching SQLite
  store = openStore();
  const summary = store.replaceMasterData(validated);
  console.log(`Imported ${summary.vendors} vendors and ${summary.purchase_orders} purchase orders from configured files.`);
  console.log(`Invoice history and existing PO consumption were preserved. Omitted IDs were removed from the active reference data.`);
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
} finally { if (store) store.close(); }
