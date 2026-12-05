// BRO-8808: Common Crawl connect-refused routes via the proxy chain; IA auth keys; typed access errors.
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

test('Common Crawl connect-refused: answered via proxy, one in flight, then stays on the proxy; no proxy = typed ip-blocked', async () => {
  const realFetch = globalThis.fetch; let direct = 0; let inflight = 0; let maxInflight = 0; const urls = [];
  globalThis.fetch = async () => { direct++; throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }) }); };
  process.env.CC_PROXY_GAP_MS = '0';
  try {
    UF.resetCcProxy();
    UF.defaultDeps.proxyFetch = async (u) => { inflight++; maxInflight = Math.max(maxInflight, inflight); urls.push(u); await new Promise((r) => setTimeout(r, 5)); inflight--; return { content: '[{"id":"CC-MAIN-2026-47"}]' }; };
    const d = UF.defaultDeps();
    const first = await d.fetchText('https://index.commoncrawl.org/q1'); // the refusal latches the process onto the proxy
    const outs = [first, ...await Promise.all([2, 3].map((i) => d.fetchText(`https://index.commoncrawl.org/q${i}`)))];
    assert.deepEqual(outs, ['[{"id":"CC-MAIN-2026-47"}]', '[{"id":"CC-MAIN-2026-47"}]', '[{"id":"CC-MAIN-2026-47"}]']);
    assert.equal(maxInflight, 1); assert.equal(direct, 1); assert.equal(urls.length, 3);
    // proxy unavailable (returns null): typed ip-blocked, not a generic error
    UF.defaultDeps.proxyFetch = async (u, o) => { o.onSkip('sb-unavailable'); return null; };
    await assert.rejects(() => d.fetchText('https://index.commoncrawl.org/q9'), (e) => e.kind === 'index_ip_blocked');
    // the proxy tried and failed (502): an ordinary transient error, NOT an access block
    UF.defaultDeps.proxyFetch = async () => null;
    await assert.rejects(() => d.fetchText('https://index.commoncrawl.org/q8'), (e) => !e.kind && !e.status);
    // a non-CC host is never proxied
    UF.resetCcProxy();
    await assert.rejects(() => d.fetchText('https://example.com/x'), (e) => !e.kind);
  } finally { globalThis.fetch = realFetch; delete UF.defaultDeps.proxyFetch; UF.resetCcProxy(); }
});

test('index_ip_blocked is not retried (each retry is a paid proxy call) and a proxied 404 is "no captures", not a block', async () => {
  let calls = 0;
  await assert.rejects(() => UF.fetchIndexWithRetry('https://index.commoncrawl.org/q', { fetchText: async () => { calls++; throw AC.ipBlockedError('u'); }, indexBreaker: {} }, { method: 'COMMON_CRAWL', sleep: async () => {} }), (e) => e.kind === 'index_ip_blocked');
  assert.equal(calls, 1);
  const realFetch = globalThis.fetch; process.env.CC_PROXY_GAP_MS = '0';
  globalThis.fetch = async () => { throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('x'), { code: 'ECONNREFUSED' }) }); };
  try {
    UF.resetCcProxy(); UF.defaultDeps.proxyFetch = async () => ({ content: '', status: 404 });
    await assert.rejects(() => UF.defaultDeps().fetchText('https://index.commoncrawl.org/q'), (e) => e.status === 404 && !e.kind);
  } finally { globalThis.fetch = realFetch; delete UF.defaultDeps.proxyFetch; UF.resetCcProxy(); }
  assert.equal(AC.isConnectRefused(Object.assign(new Error('x'), { code: 'ECONNRESET' })), false);
});
