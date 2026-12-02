// Small network policy helpers kept separate so CORS and rate limits can be tested without starting the server.
function entries(list) {
  if (Array.isArray(list)) return list.map((x) => String(x).trim()).filter(Boolean);
  return String(list || '').split(',').map((x) => x.trim()).filter(Boolean);
}

// Match only a single wildcard in the hostname, with an optional configured port.
function wildcardMatch(origin, entry) {
  const m = /^(https?):\/\/([^/:]+)(?::(\d+))?$/.exec(entry);
  const o = /^(https?):\/\/([^/:]+)(?::(\d+))?$/.exec(origin);
  if (!m || !o || m[1] !== o[1] || (m[2].match(/\*/g) || []).length !== 1 || (m[3] || '') !== (o[3] || '')) return false;
  const [left, right] = m[2].split('*');
  return o[2].startsWith(left) && o[2].endsWith(right) && o[2].length > left.length + right.length;
}

function isAllowed(origin, list) {
  if (!origin) return false;
  const configured = entries(list);
  if (configured.includes('*')) return true;
  return configured.some((entry) => entry.includes('*') ? wildcardMatch(origin, entry) : entry === origin);
}

function applyCors(req, res, list) {
  const configured = entries(list);
  if (!configured.length) return false;
  const origin = req.headers?.origin;
  const allowed = isAllowed(origin, configured);
  if (allowed) {
    res.setHeader('access-control-allow-origin', configured.includes('*') ? '*' : origin);
    res.setHeader('vary', 'Origin');
  }
  if (req.method === 'OPTIONS') {
    res.setHeader('access-control-allow-methods', 'GET,POST,DELETE,OPTIONS');
    res.setHeader('access-control-allow-headers', 'content-type, x-admin-key');
    res.setHeader('access-control-max-age', '600');
  }
  return allowed;
}

function clientIp(req, trustProxy = false) {
  if (trustProxy) {
    // Check the actual X-Forwarded-For shape in Render logs before enabling TRUST_PROXY; use only the last proxy-added entry.
    const parts = String(req.headers?.['x-forwarded-for'] || '').split(',').map((x) => x.trim()).filter(Boolean);
    if (parts.length) return parts[parts.length - 1];
  }
  return req.socket?.remoteAddress || 'local';
}

function createRateLimiter({ limit = 10, windowMs = 60_000, now = Date.now } = {}) {
  const hits = new Map();
  return {
    allow(key = 'global') {
      const at = now();
      const recent = (hits.get(key) || []).filter((t) => at - t < windowMs);
      if (recent.length >= limit) { hits.set(key, recent); return false; }
      recent.push(at); hits.set(key, recent);
      if (hits.size > 5000) hits.delete(hits.keys().next().value);
      return true;
    },
    size: () => hits.size,
  };
}

module.exports = { originAllowed: isAllowed, applyCors, clientIp, createRateLimiter };
