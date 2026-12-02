const { spawnSync } = require('node:child_process');

const tests = [
  'rules', 'features', 'pipeline', 'net', 'import', 'currency-regression',
  'correction-sequence', 'meridian-currency-history', 'closed-po-review', 'bank-change-settlement',
  'resubmission-policy', 'manual-approval-eligibility',
  'configured-reference-upload', 'settlement-po-ownership-api', 'document-grounding',
  'reference-view', 'configured-vendors', 'turso-storage', 'demo-isolation',
];

for (const name of tests) {
  const result = spawnSync(process.execPath, [`test/${name}.test.js`], {
    stdio: 'inherit',
    env: { ...process.env, TURSO_DATABASE_URL: '', TURSO_AUTH_TOKEN: '' },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status || 1);
}
