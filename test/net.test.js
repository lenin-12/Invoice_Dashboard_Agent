const assert = require('assert');
const { originAllowed, applyCors, clientIp, createRateLimiter } = require('../src/net');

let n = 0; const ok = (message) => { n++; console.log('PASS  ' + message); };
assert.strictEqual(originAllowed('https://invoicedesk.vercel.app', 'https://invoicedesk.vercel.app,http://localhost:5173'), true);
assert.strictEqual(originAllowed('https://other.vercel.app', 'https://*.vercel.app'), true);
assert.strictEqual(originAllowed('https://vercel.app', 'https://*.vercel.app'), false);
assert.strictEqual(originAllowed('https://other.vercel.app:3000', 'https://*.vercel.app:443'), false);
assert.strictEqual(originAllowed('https://evil.example', 'https://invoicedesk.vercel.app'), false);
assert.strictEqual(originAllowed('https://anything.example', '*'), true);
assert.strictEqual(originAllowed('https://anything.example', ''), false);
ok('CORS origin allow-list handles exact origins, host wildcards, mismatches, *, and empty configuration');

const apply = (origin, list, method = 'GET') => {
  const headers = {};
  const res = { setHeader: (key, value) => { headers[key.toLowerCase()] = value; } };
  const allowed = applyCors({ method, headers: origin ? { origin } : {} }, res, list);
  return { allowed, headers };
};
let r = apply('http://localhost:5173', 'http://localhost:5173', 'OPTIONS');
assert.strictEqual(r.headers['access-control-allow-origin'], 'http://localhost:5173'); assert.strictEqual(r.headers['access-control-allow-headers'], 'content-type, x-admin-key'); assert.strictEqual(r.headers['access-control-max-age'], '600');
r = apply('https://evil.example', 'https://good.example', 'OPTIONS'); assert.strictEqual(r.headers['access-control-allow-origin'], undefined);
r = apply('https://good.example', ''); assert.deepStrictEqual(r.headers, {});
ok('CORS reflects allowed origins and preflight headers without allowing disallowed or unconfigured origins');

assert.strictEqual(clientIp({ headers: { 'x-forwarded-for': 'spoof, client, proxy' }, socket: { remoteAddress: 'socket' } }, true), 'proxy');
assert.strictEqual(clientIp({ headers: { 'x-forwarded-for': 'spoof, proxy' }, socket: { remoteAddress: 'socket' } }, false), 'socket');
ok('client IP trusts the last forwarded entry only when TRUST_PROXY is enabled');

let now = 1000;
const perClient = createRateLimiter({ limit: 2, windowMs: 60_000, now: () => now });
assert.strictEqual(perClient.allow('a'), true); assert.strictEqual(perClient.allow('a'), true); assert.strictEqual(perClient.allow('a'), false); assert.strictEqual(perClient.allow('b'), true);
now += 60_001; assert.strictEqual(perClient.allow('a'), true);
const global = createRateLimiter({ limit: 2, windowMs: 3_600_000, now: () => now });
assert.strictEqual(global.allow(), true); assert.strictEqual(global.allow(), true); assert.strictEqual(global.allow(), false);
now += 3_600_001; assert.strictEqual(global.allow(), true);
ok('per-client and global sliding-window limits reset on an injected clock');

console.log(`\n${n} network checks passed`);
