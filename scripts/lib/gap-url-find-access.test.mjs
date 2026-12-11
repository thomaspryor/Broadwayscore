// BRO-8808/BRO-8822: Common Crawl connect-refused routes to the index files; IA auth keys; typed access errors.
// Run: node --test scripts/lib/gap-url-find-access.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
// BRO-9097: the CC proxy lane (paid) is off here unless a test injects defaultDeps.ccProxyFetch; never a live SB call from a unit test.
process.env.CC_PROXY_DAILY_CAP = '0';
process.env.CC_PROXY_RETRY_MS = '5';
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

test('BRO-9097: CC index via the proxy lane first: body answers, "No Captures" 404 is the empty answer, a miss falls to the files without a paid retry', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs'); const { tmpdir } = await import('node:os'); const path = (await import('node:path')).default;
  const dir = mkdtempSync(path.join(tmpdir(), 'cc-proxy-'));
  const realFetch = globalThis.fetch; const prev = { cap: process.env.CC_PROXY_DAILY_CAP, d: process.env.ARCHIVE_RATE_DIR };
  const proxied = []; const viaFiles = [];
  try {
    process.env.CC_PROXY_DAILY_CAP = '50'; process.env.ARCHIVE_RATE_DIR = dir;
    globalThis.fetch = async () => { throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }) }); };
    UF.resetCcRoute();
    UF.defaultDeps.ccFileRoute = async (u) => { viaFiles.push(u); throw Object.assign(new Error('data.commoncrawl.org HTTP 503'), { status: 503 }); };
    let answer = { content: '{"url":"https://www.nytimes.com/x","timestamp":"20091022","status":"200"}\n' };
    UF.defaultDeps.ccProxyFetch = async (u, o) => { proxied.push([u, o.transparentStatus]); return typeof answer === 'function' ? answer() : answer; };
    const d = UF.defaultDeps();
    assert.match(await d.fetchText('https://index.commoncrawl.org/CC-MAIN-2009-index?url=nytimes.com/x'), /nytimes/);
    assert.deepEqual(proxied[0][1], true); assert.equal(viaFiles.length, 0, 'answered by the proxy, files never read');
    answer = { content: '', status: 404, notFoundBody: '{"message": "No Captures found for: x"}' };
    await assert.rejects(() => d.fetchText('https://index.commoncrawl.org/q2'), (e) => e.status === 404 && e.ccNoCaptures);
    // fetchIndexWithRetry reads that 404 as an empty answer (no captures), not an error
    assert.equal(await UF.fetchIndexWithRetry('https://index.commoncrawl.org/q2b', { fetchText: d.fetchText }, { method: 'COMMON_CRAWL', sleep: async () => {} }).catch((e) => e.status), 404);
    // a non-"No Captures" proxy 404 is a miss: the files are asked, and their failure is not retried (the proxy was paid)
    answer = { content: '', status: 404, notFoundBody: '<html>404</html>' };
    proxied.length = 0; viaFiles.length = 0;
    await assert.rejects(() => UF.fetchIndexWithRetry('https://index.commoncrawl.org/q3', { fetchText: d.fetchText, indexBreaker: {} }, { method: 'COMMON_CRAWL', sleep: async () => {} }), (e) => e.status === 503 && e.proxyTried);
    assert.equal(proxied.length, 1, 'one paid proxy try for the query'); assert.equal(viaFiles.length, 1);
  } finally {
    globalThis.fetch = realFetch; delete UF.defaultDeps.ccProxyFetch; delete UF.defaultDeps.ccFileRoute; UF.resetCcRoute();
    process.env.CC_PROXY_DAILY_CAP = prev.cap; if (prev.d === undefined) delete process.env.ARCHIVE_RATE_DIR; else process.env.ARCHIVE_RATE_DIR = prev.d;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('BRO-9097: an upstream CC 502/504 through the proxy is asked again (bounded); a proxy timeout or cap is not', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs'); const { tmpdir } = await import('node:os'); const path = (await import('node:path')).default;
  const dir = mkdtempSync(path.join(tmpdir(), 'cc-retry-'));
  const realFetch = globalThis.fetch; const prev = { cap: process.env.CC_PROXY_DAILY_CAP, d: process.env.ARCHIVE_RATE_DIR, r: process.env.CC_PROXY_RETRY_MS };
  try {
    process.env.CC_PROXY_DAILY_CAP = '50'; process.env.ARCHIVE_RATE_DIR = dir;
    globalThis.fetch = async () => { throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }) }); };
    UF.resetCcRoute();
    const files = []; UF.defaultDeps.ccFileRoute = async (u) => { files.push(u); throw Object.assign(new Error('HTTP 503'), { status: 503 }); };
    let calls = 0;
    UF.defaultDeps.ccProxyFetch = async () => { calls++; return calls < 3 ? null : { content: '{"url":"https://variety.com/x"}\n' }; };
    const d = UF.defaultDeps();
    assert.match(await d.fetchText('https://index.commoncrawl.org/q1', { timeoutMs: 60000 }), /variety/);
    assert.equal(calls, 3, 'two upstream misses, answered on the third proxy try'); assert.equal(files.length, 0);
    calls = 0; UF.defaultDeps.ccProxyFetch = async () => { calls++; return null; };
    await assert.rejects(() => d.fetchText('https://index.commoncrawl.org/q2', { timeoutMs: 60000 }), (e) => e.status === 503 && e.proxyTried);
    assert.equal(calls, 4, 'at most CC_PROXY_TRIES (4) paid tries, then the files');
    calls = 0; UF.defaultDeps.ccProxyFetch = async (u, o) => { calls++; o.onSkip('sb-budget'); return null; };
    await assert.rejects(() => d.fetchText('https://index.commoncrawl.org/q3', { timeoutMs: 60000 }), (e) => e.status === 503 && !e.proxyTried);
    assert.equal(calls, 1, 'a skip (no request made) is not retried and marks nothing paid');
  } finally {
    globalThis.fetch = realFetch; delete UF.defaultDeps.ccProxyFetch; delete UF.defaultDeps.ccFileRoute; UF.resetCcRoute();
    process.env.CC_PROXY_DAILY_CAP = prev.cap; if (prev.d === undefined) delete process.env.ARCHIVE_RATE_DIR; else process.env.ARCHIVE_RATE_DIR = prev.d;
    rmSync(dir, { recursive: true, force: true });
  }
});
