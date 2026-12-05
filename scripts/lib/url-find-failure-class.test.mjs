import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const FC = require('./url-find-failure-class.js');
const UF = require('./gap-url-find.js');
const H = require('./url-find-method-health.js');
const N = require('./gap-recovery-nightly.js');

const refused = () => Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
const http = (status, message) => Object.assign(new Error(message || `HTTP ${status}`), { status });
const proxyOk = async () => ({ ok: true, status: 200 });
const proxyFail = async () => ({ ok: false, status: 502 });

test('connect refused here + 200 via proxy = blocked_us', async () => {
  const r = await FC.classifyFailure(refused(), { probe: proxyOk, url: 'https://index.commoncrawl.org/x' });
  assert.equal(r.cls, 'blocked_us'); assert.equal(r.confirmed, true);
});
test('403 here + 200 via proxy = blocked_us', async () => {
  assert.equal((await FC.classifyFailure(http(403), { probe: proxyOk, url: 'u' })).cls, 'blocked_us');
});
test('fails from both IPs = down', async () => {
  assert.equal((await FC.classifyFailure(refused(), { probe: proxyFail, url: 'u' })).cls, 'down');
  assert.equal((await FC.classifyFailure(http(503), { probe: proxyFail, url: 'u' })).cls, 'down');
});
test('403 "requires authorization" = auth_required, no probe spent', async () => {
  let probed = 0;
  const e = http(403, 'This type of CDX query requires authorization.');
  assert.equal((await FC.classifyFailure(e, { probe: async () => { probed++; return { ok: true }; }, url: 'u' })).cls, 'auth_required');
  assert.equal((await FC.classifyFailure(Object.assign(new Error('x'), { kind: 'archive_auth_required' }))).cls, 'auth_required');
  assert.equal(probed, 0);
});
test('429 = rate_limited; 503 answered via proxy = transient (not down)', async () => {
  assert.equal((await FC.classifyFailure(http(429))).cls, 'rate_limited');
  assert.equal((await FC.classifyFailure(http(503), { probe: proxyOk, url: 'u' })).cls, 'transient');
});
test('no second IP available never yields "down"', async () => {
  assert.notEqual((await FC.classifyFailure(http(503))).cls, 'down');
  assert.notEqual((await FC.classifyFailure(refused())).cls, 'down');
});
test('class guard: every URL_FIND method has a failure rule', () => {
  assert.deepEqual(Object.keys(FC.METHOD_FAILURE_RULES).sort(), [...UF.METHODS].sort());
});
test('breaker opening probes once, labels the class, and caches per method', async () => {
  UF.resetIndexBreaker(); UF.resetFailureClassCache(); UF.resetIndexPacing();
  let probes = 0;
  const deps = { indexBreaker: {}, proxyProbe: async () => { probes++; return { ok: true }; }, fetchText: async () => { throw refused(); } };
  let err;
  try { await UF.fetchIndexWithRetry('https://index.commoncrawl.org/q', deps, { method: 'COMMON_CRAWL', tries: 9, baseMs: 0, sleep: async () => {} }); } catch (e) { err = e; }
  assert.equal(err.indexDown, true);
  assert.equal(err.failureClass, 'blocked_us');
  assert.equal(probes, 1);
  assert.match(UF.indexDownLabel('COMMON_CRAWL', err), /^\[index_down_this_run\] COMMON_CRAWL blocked_us: /);
  UF.resetFailureClassCache();
});
test('error strings read back to classes, incl. typed 8000/8808 blocks and SERP', () => {
  assert.equal(FC.failureClassFromError('[index_down_this_run] COMMON_CRAWL blocked_us: fetch failed'), 'blocked_us');
  assert.equal(FC.failureClassFromError('sitemap 2026-11-02: down: HTTP 503'), 'down');
  assert.equal(FC.failureClassFromError('archive_auth_required'), 'auth_required');
  assert.equal(FC.failureClassFromError('serp_unavailable'), 'down');
  assert.equal(FC.failureClassFromError('WAYBACK_CDX HTTP 503'), null);
});
test('method health + nightly text say "blocking us" / "needs login", not down', () => {
  const now = Date.now();
  const mk = (m, err, st = 'error') => ({ strategy: 'URL_FIND', ts: new Date(now - 1000).toISOString(), detail: { methods: { [m]: st }, methodErrors: { [m]: err } } });
  const rows = [];
  for (let i = 0; i < 6; i++) rows.push(mk('COMMON_CRAWL', '[index_down_this_run] COMMON_CRAWL blocked_us: fetch failed'), mk('WAYBACK_CDX', 'archive_auth_required', 'archive_auth_required'));
  const rates = H.urlFindMethodErrorRates(rows, { nowMs: now });
  const by = Object.fromEntries(rates.map((r) => [r.method, r]));
  assert.equal(by.COMMON_CRAWL.failureLabel, 'blocking us');
  assert.equal(by.WAYBACK_CDX.failureLabel, 'needs login');
  const alerts = N.decideAlerts({ methodErrorRates: rates });
  const t = alerts.find((a) => a.key === 'url_find_method_failing').text;
  assert.match(t, /COMMON_CRAWL \[blocking us\]/); assert.match(t, /WAYBACK_CDX \[needs login\]/);
  assert.doesNotMatch(t, /\bdown\b/);
});
test('second-IP probe asks a light endpoint for the index hosts, the url itself otherwise', () => {
  assert.match(FC.probeUrlFor('https://index.commoncrawl.org/CC-MAIN-2024-10-index?url=x/*'), /collinfo\.json$/);
  assert.match(FC.probeUrlFor('https://web.archive.org/cdx/search/cdx?url=x&matchType=prefix'), /url=example\.com&limit=1/);
  assert.equal(FC.probeUrlFor('https://www.nytimes.com/sitemap.xml'), 'https://www.nytimes.com/sitemap.xml');
});
test('review fixes: 404 untagged and unprobed; no-proxy / broken probe never say down; cache keyed by symptom', async () => {
  let n = 0;
  assert.equal(FC.classifyLocal(http(404)).cls, null);
  assert.equal((await FC.classifyFailure(refused(), { probe: async () => ({ ok: false, noProxy: true }), url: 'u' })).cls, 'blocked_us');
  assert.notEqual((await FC.classifyFailure(http(503), { probe: async () => { throw new Error('t'); }, url: 'u' })).cls, 'down');
  const cache = {}; const probe = async () => { n++; return { ok: true }; };
  await FC.confirmMethodFailure('M', http(503), { probe, url: 'u', cache });
  await FC.confirmMethodFailure('M', http(503), { probe, url: 'u', cache });
  await FC.confirmMethodFailure('M', refused(), { probe, url: 'u', cache });
  assert.equal(n, 2);
});
test('makeProxyProbe goes through the injected proxy wrapper; a skipped proxy is noProxy, not a failure', async () => {
  const seen = [];
  const ok = FC.makeProxyProbe({ fetchViaProxy: async (u) => { seen.push(u); return { content: '[{}]' }; } });
  assert.deepEqual(await ok('https://index.commoncrawl.org/CC-MAIN-2024-10-index?url=x'), { ok: true });
  assert.match(seen[0], /collinfo\.json$/);
  const skipped = FC.makeProxyProbe({ fetchViaProxy: async (u, o) => { o.onSkip('sb-credits-low'); return null; } });
  assert.equal((await skipped('u')).noProxy, true);
  assert.deepEqual(await FC.makeProxyProbe({ fetchViaProxy: async () => null })('u'), { ok: false });
});
test('class guard: the failure-class file never requires scraper.js (digest/nightly must stay light)', async () => {
  const src = (await import('node:fs')).readFileSync(new URL('./url-find-failure-class.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /require\(\s*['"][^'"]*scraper(?:\.js)?['"]/);
});

test('BRO-8808: a query that already went through the proxy and failed is never blocked_us', async () => {
  process.env.CC_PROXY_GAP_MS = '0';
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('x'), { code: 'ECONNREFUSED' }) }); };
  let err;
  try {
    UF.resetCcProxy(); UF.defaultDeps.proxyFetch = async () => null; // ScrapingBee tried, CC answered 504
    await UF.defaultDeps().fetchText('https://index.commoncrawl.org/q').catch((e) => { err = e; });
  } finally { globalThis.fetch = realFetch; delete UF.defaultDeps.proxyFetch; UF.resetCcProxy(); }
  assert.equal(err && err.message, 'proxy fetch failed');
  assert.equal(FC.classifyLocal(err).cls, 'transient');
  assert.equal((await FC.classifyFailure(err, { probe: async () => ({ ok: true }), url: 'https://index.commoncrawl.org/q' })).cls, 'transient');
  assert.equal((await FC.classifyFailure(err, { probe: async () => ({ ok: false }), url: 'https://index.commoncrawl.org/q' })).cls, 'down');
});

test('BRO-8808: only a second-IP-confirmed blocked_us is written to the ledger (exhaustion reads it as access)', async () => {
  assert.equal(FC.ledgerClass(await FC.classifyFailure(refused(), { probe: proxyOk, url: 'https://web.archive.org/cdx/search/cdx?url=x' })), 'blocked_us');
  assert.equal(FC.ledgerClass(await FC.classifyFailure(refused(), {})), null); // no second IP: unconfirmed, untagged
  assert.equal(FC.ledgerClass(await FC.classifyFailure(refused(), { probe: async () => ({ noProxy: true }), url: 'u' })), null);
  assert.equal(FC.ledgerClass(await FC.classifyFailure(refused(), { probe: async () => { throw new Error('x'); }, url: 'u' })), null);
  assert.equal(FC.ledgerClass(await FC.classifyFailure(refused(), { probe: async () => ({ ok: false }), url: 'u' })), 'down');
  assert.equal(FC.ledgerClass({ cls: 'auth_required', confirmed: false }), 'auth_required');
});
