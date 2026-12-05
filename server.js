#!/usr/bin/env node
/* BusWise server: serves ./public and proxies a small, validated set of read-only requests to RTA Wojhati.
   No database, no accounts: everything a user saves stays in their own browser.

     node server.js          real Wojhati       (http://localhost:3000)
     node server.js --mock   synthetic demo data (no network needed)

   Environment: PORT (Render sets it), UPSTREAMS="url1,url2", RATE_LIMIT_PER_MIN (default 90 per IP) */
'use strict';
const http = require('http'), fs = require('fs'), path = require('path'), zlib = require('zlib');

const PORT = +process.env.PORT || 3000;
const MOCK = process.argv.includes('--mock');
const RATE = +process.env.RATE_LIMIT_PER_MIN || 90;
// Tried in order; the first that answers with JSON wins and is remembered.
const UPSTREAMS = (process.env.UPSTREAMS || 'http://api.wojhati.rta.ae/dub/,https://api.wojhati.rta.ae/dub/,https://wojhati.rta.ae/dub/')
  .split(',').map(s => s.trim()).filter(Boolean).map(s => (s.endsWith('/') ? s : s + '/'));
let preferred = 0;
const PUB = path.join(__dirname, 'public');
const mock = MOCK ? require('./test/mock.js') : null;
const log = (...a) => console.log(new Date().toISOString(), ...a);

/* ---------- what the proxy will forward ---------- */
const COMMON = ['language', 'outputFormat', 'coordOutputFormat'];
const ENDPOINTS = {
  XML_STOPFINDER_REQUEST: { params: [...COMMON, 'type_sf', 'name_sf'], ttl: 300e3 },
  XML_TRIP_REQUEST2: {
    params: [...COMMON, 'type_origin', 'name_origin', 'type_destination', 'name_destination', 'itdDate', 'itdTime',
      'itdTripDateTimeDepArr', 'useRealtime', 'calcNumberOfTrips', 'routeType'],
    ttl: 20e3,
  },
};
const RULES = { itdDate: /^\d{8}$/, itdTime: /^\d{4}$/, itdTripDateTimeDepArr: /^(dep|arr)$/, routeType: /^[A-Z]{1,20}$/, calcNumberOfTrips: /^\d{1,2}$/, useRealtime: /^[01]$/ };

function cleanQuery(name, url) {
  const spec = ENDPOINTS[name], out = new URLSearchParams();
  for (const k of [...spec.params].sort()) {
    let v = url.searchParams.get(k);
    if (v == null || v === '') continue;
    v = v.slice(0, 400);
    if (RULES[k] && !RULES[k].test(v)) throw new HttpError(400, `Invalid ${k}.`);
    out.set(k, v);
  }
  out.set('outputFormat', 'JSON');
  return out;
}
class HttpError extends Error { constructor(code, msg) { super(msg); this.code = code; } }

/* ---------- small TTL cache with request coalescing ---------- */
const cache = new Map(), inflight = new Map();
async function cached(key, ttl, fn) {
  const hit = cache.get(key);
  if (hit && hit.exp > Date.now()) return hit.body;
  if (inflight.has(key)) return inflight.get(key);
  const p = fn().then(body => {
    if (cache.size >= 500) cache.delete(cache.keys().next().value);
    cache.set(key, { exp: Date.now() + ttl, body });
    return body;
  }).finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

/* ---------- upstream with fail-over ---------- */
async function upstream(name, query) {
  const order = UPSTREAMS.map((_, i) => (i + preferred) % UPSTREAMS.length);
  let last = 'no upstream answered';
  for (const i of order) {
    try {
      const r = await fetch(`${UPSTREAMS[i]}${name}?${query}`, {
        headers: { 'user-agent': 'BusWise/1.0 (personal journey planner)', accept: 'application/json' },
        signal: AbortSignal.timeout(12000),
      });
      const text = await r.text();
      JSON.parse(text);                                   // must be JSON, otherwise try the next host
      if (r.ok) { preferred = i; return text; }
      last = `HTTP ${r.status}`;
    } catch (e) { last = e.name === 'TimeoutError' ? 'timed out' : String(e.message || e); }
    log('[upstream failed]', UPSTREAMS[i], last);
  }
  throw new HttpError(502, `Wojhati could not be reached (${last}).`);
}

/* ---------- per-IP rate limit (in memory) ---------- */
const hits = new Map();
setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (v.reset < now) hits.delete(k); }, 60e3).unref();
function limited(req) {
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '?';
  const now = Date.now();
  let h = hits.get(ip);
  if (!h || h.reset < now) { h = { n: 0, reset: now + 60e3 }; hits.set(ip, h); }
  return ++h.n > RATE ? Math.ceil((h.reset - now) / 1000) : 0;
}

/* ---------- responses ---------- */
const CSP = [
  "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src https://fonts.gstatic.com", "img-src 'self' data: https://tile.openstreetmap.org https://*.tile.openstreetmap.org",
  "connect-src 'self'", "manifest-src 'self'", "worker-src 'self'", "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'",
].join('; ');
function baseHeaders(req) {
  const h = {
    'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'strict-origin-when-cross-origin',
    'permissions-policy': 'camera=(), microphone=(), geolocation=()', 'content-security-policy': CSP,
  };
  if (req.headers['x-forwarded-proto'] === 'https') h['strict-transport-security'] = 'max-age=15552000';
  return h;
}
const COMPRESSIBLE = /^(text\/|application\/(json|javascript|manifest\+json)|image\/svg)/;
function send(req, res, code, body, headers = {}) {
  let buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const h = { ...baseHeaders(req), ...headers };
  if (buf.length > 1024 && COMPRESSIBLE.test(h['content-type'] || '') && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
    buf = zlib.gzipSync(buf); h['content-encoding'] = 'gzip'; h.vary = 'Accept-Encoding';
  }
  h['content-length'] = buf.length;
  res.writeHead(code, h);
  res.end(req.method === 'HEAD' ? undefined : buf);
}
const sendJson = (req, res, code, obj, extra = {}) =>
  send(req, res, code, JSON.stringify(obj), { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra });

/* ---------- static files ---------- */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.png': 'image/png', '.txt': 'text/plain; charset=utf-8' };
async function serveStatic(req, res, pathname) {
  let rel;
  try { rel = decodeURIComponent(pathname); } catch (e) { return sendJson(req, res, 400, { error: 'Bad request.' }); }
  if (rel.endsWith('/')) rel += 'index.html';
  const file = path.normalize(path.join(PUB, rel));
  if (file !== PUB && !file.startsWith(PUB + path.sep)) return sendJson(req, res, 403, { error: 'Forbidden.' });
  let st;
  try { st = await fs.promises.stat(file); } catch (e) { return sendJson(req, res, 404, { error: 'Not found.' }); }
  if (!st.isFile()) return sendJson(req, res, 404, { error: 'Not found.' });
  const etag = `W/"${st.size.toString(16)}-${Math.round(st.mtimeMs).toString(16)}"`;
  const ext = path.extname(file);
  // app files are revalidated every time (so a deploy reaches phones at once); bundled libraries and icons can sit in cache
  const longLived = rel.startsWith('/vendor/') || /\.(png|svg)$/.test(ext);
  const headers = { 'content-type': MIME[ext] || 'application/octet-stream', etag, 'cache-control': longLived ? 'public, max-age=86400' : 'no-cache' };
  if (req.headers['if-none-match'] === etag) { res.writeHead(304, { ...baseHeaders(req), etag, 'cache-control': headers['cache-control'] }); return res.end(); }
  send(req, res, 200, await fs.promises.readFile(file), headers);
}

/* ---------- routing ---------- */
const server = http.createServer(async (req, res) => {
  try {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(req, res, 405, { error: 'Method not allowed.' }, { allow: 'GET, HEAD' });
    if (req.url.length > 2500) return sendJson(req, res, 414, { error: 'Request too long.' });
    const url = new URL(req.url, 'http://x');

    if (url.pathname === '/healthz') return sendJson(req, res, 200, { ok: true, mock: MOCK, upstream: MOCK ? null : UPSTREAMS[preferred] });

    if (url.pathname.startsWith('/api/')) {
      const name = url.pathname.slice(5);
      if (!ENDPOINTS[name]) return sendJson(req, res, 404, { error: 'Not found.' });
      const wait = limited(req);
      if (wait) return sendJson(req, res, 429, { error: `Too many requests. Try again in ${wait} seconds.` }, { 'retry-after': String(wait) });
      const q = cleanQuery(name, url);
      if (MOCK) {
        const params = Object.fromEntries(q);
        const data = name === 'XML_STOPFINDER_REQUEST' ? mock.stopfinder(params.name_sf || '') : mock.trip(params);
        return sendJson(req, res, 200, data, { 'x-buswise-demo': '1' });
      }
      const body = await cached(`${name}?${q}`, ENDPOINTS[name].ttl, () => upstream(name, q));
      return send(req, res, 200, body, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    }
    return await serveStatic(req, res, url.pathname);
  } catch (e) {
    if (e instanceof HttpError) return sendJson(req, res, e.code, { error: e.message });
    log('[error]', e);
    if (!res.headersSent) sendJson(req, res, 500, { error: 'Something went wrong on the server.' });
  }
});
// Longer than the 60 s idle timeout of common load balancers, so Render's proxy never reuses a connection we already closed.
server.keepAliveTimeout = 65e3; server.headersTimeout = 66e3; server.requestTimeout = 30e3;

server.listen(PORT, '0.0.0.0', () => log(`BusWise on http://localhost:${PORT}  (${MOCK ? 'MOCK data' : 'live Wojhati via ' + UPSTREAMS.join(' | ')})`));

function shutdown(sig) {
  log(`${sig}: shutting down`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 8e3).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', e => log('[unhandledRejection]', e));
