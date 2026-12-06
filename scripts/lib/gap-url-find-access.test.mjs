// BRO-8808/BRO-8822: Common Crawl connect-refused routes to the index files; IA auth keys; typed access errors.
// Run: node --test scripts/lib/gap-url-find-access.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const AC = require('./archive-cdx.js');
const UF = require('./gap-url-find.js');

test('isConnectRefused reads the fetch cause chain', () => {
  const e = new TypeError('fetch failed'); e.cause = Object.assign(new Error('connect ECONNREFUSED 1.2.3.4:443'), { code: 'ECONNREFUSED' });
  assert.equal(AC.isConnectRefused(e), true);
  assert.equal(AC.isConnectRefused(new Error('HTTP 503')), false);
  assert.equal(AC.isCcIndexUrl('https://index.commoncrawl.org/collinfo.json'), true);
  assert.equal(AC.isCcIndexUrl('https://data.commoncrawl.org/x'), false);
});

test('IA S3 keys become an Authorization: LOW header; none without keys', () => {
  assert.deepEqual(AC.archiveRequestHeaders('https://web.archive.org/cdx/search/cdx?url=x', {}, {}), {});
  assert.deepEqual(AC.archiveRequestHeaders('https://web.archive.org/cdx/search/cdx?url=x', {}, { IA_S3_ACCESS_KEY: 'k', IA_S3_SECRET_KEY: 's' }), { Authorization: 'LOW k:s' });
});

// BRO-8822: the proxy route never answered (ScrapingBee 503/504 on CC); the fallback is data.commoncrawl.org's files.
test('Common Crawl connect-refused: answered from the index files, latched for the process; 5xx falls through per query', async () => {
  const realFetch = globalThis.fetch; let direct = 0; const viaFiles = [];
  globalThis.fetch = async () => { direct++; throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }) }); };
  try {
    UF.resetCcRoute();
    UF.defaultDeps.ccFileRoute = async (u) => { viaFiles.push(u); return '{"url":"https://x/y","timestamp":"2019","status":"200"}'; };
    const d = UF.defaultDeps();
    const outs = [await d.fetchText('https://index.commoncrawl.org/q1'), await d.fetchText('https://index.commoncrawl.org/q2')];
    assert.equal(outs.length, 2); assert.equal(direct, 1, 'one refused connect, then straight to the files'); assert.equal(viaFiles.length, 2);
    // a file-route failure is thrown tagged, never an ip-block
    UF.defaultDeps.ccFileRoute = async () => { throw Object.assign(new Error('data.commoncrawl.org HTTP 503'), { status: 503 }); };
    await assert.rejects(() => d.fetchText('https://index.commoncrawl.org/q9'), (e) => e.ccFileRoute && e.status === 503 && !e.kind);
    // index server answers 503: this query goes to the files, the server is still tried next time
    UF.resetCcRoute(); direct = 0; viaFiles.length = 0;
    UF.defaultDeps.ccFileRoute = async (u) => { viaFiles.push(u); return ''; };
    globalThis.fetch = async () => { direct++; return new Response('busy', { status: 503 }); };
    await d.fetchText('https://index.commoncrawl.org/collinfo.json'); await d.fetchText('https://index.commoncrawl.org/q3');
    assert.equal(direct, 2); assert.equal(viaFiles.length, 2);
    // a non-CC host never goes to the files
    globalThis.fetch = async () => { throw new TypeError('fetch failed'); };
    await assert.rejects(() => d.fetchText('https://example.com/x'), (e) => !e.ccFileRoute);
    assert.equal(viaFiles.length, 2);
  } finally { globalThis.fetch = realFetch; delete UF.defaultDeps.ccFileRoute; UF.resetCcRoute(); }
});

test('index_ip_blocked is not retried (each retry is a paid proxy call) ', async () => {
  let calls = 0;
  await assert.rejects(() => UF.fetchIndexWithRetry('https://index.commoncrawl.org/q', { fetchText: async () => { calls++; throw AC.ipBlockedError('u'); }, indexBreaker: {} }, { method: 'COMMON_CRAWL', sleep: async () => {} }), (e) => e.kind === 'index_ip_blocked');
  assert.equal(calls, 1);
  assert.equal(AC.isConnectRefused(Object.assign(new Error('x'), { code: 'ECONNRESET' })), false);
});

test('BRO-8822 ship-check: file-route 404 becomes 502 (never "no captures"); its breaker-opening failure is not proxy-confirmed', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }) }); };
  try {
    UF.resetCcRoute();
    UF.defaultDeps.ccFileRoute = async () => { throw Object.assign(new Error('HTTP 404 x'), { status: 404 }); };
    await assert.rejects(() => UF.defaultDeps().fetchText('https://index.commoncrawl.org/q'), (e) => e.status === 502 && e.ccFileRoute);
  } finally { globalThis.fetch = realFetch; delete UF.defaultDeps.ccFileRoute; UF.resetCcRoute(); }
  let probes = 0;
  const fileErr = () => Object.assign(new Error('HTTP 503 data.commoncrawl.org'), { status: 503, ccFileRoute: true });
  const deps = { fetchText: async () => { throw fileErr(); }, indexBreaker: { COMMON_CRAWL: 7.5 }, proxyProbe: async () => { probes++; return { ok: false }; } };
  UF.resetFailureClassCache();
  await assert.rejects(() => UF.fetchIndexWithRetry('https://index.commoncrawl.org/CC-MAIN-2019-13-index?url=x/*', deps, { method: 'COMMON_CRAWL', sleep: async () => {} }), (e) => e.indexDown && !e.failureClass);
  assert.equal(probes, 0);
  UF.resetIndexBreaker(deps.indexBreaker); UF.resetIndexPacing();
});
