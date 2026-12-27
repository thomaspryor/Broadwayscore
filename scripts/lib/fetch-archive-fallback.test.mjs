// BRO-8740 cousin: archive.org CDX answered in 13-44s on 2026-12-04 while the
// fallback gave it 15s, and any failure read "no archive.org capture".
// Run: node --test scripts/lib/fetch-archive-fallback.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const FAF = require('./fetch-archive-fallback.js');
const deadLive = async () => { throw new Error('HTTP 403'); };

test('CDX timeout covers a healthy-but-slow archive answer (measured up to 44s; archive.org cuts at 60s)', () => {
  assert.ok(FAF.CDX_TIMEOUT_MS >= 45000, String(FAF.CDX_TIMEOUT_MS));
});

test('an index 503/timeout is "index unavailable, capture unknown", never "no archive.org capture"', async () => {
  const r = await FAF.fetchWithArchiveFallback('https://example.com/a', { fetchPageFn: deadLive, fetchJson: async () => { throw new Error('CDX HTTP 503'); } });
  assert.equal(r.html, null);
  assert.match(r.error, /archive\.org index unavailable \(CDX HTTP 503\), capture unknown/);
  assert.doesNotMatch(r.error, /no archive\.org capture/);
});

test('an index that answers with no rows is still "no archive.org capture"', async () => {
  const r = await FAF.fetchWithArchiveFallback('https://example.com/a', { fetchPageFn: deadLive, fetchJson: async () => [['timestamp']] });
  assert.match(r.error, /no archive\.org capture$/);
});

test('an empty CDX body (archive.org\'s "no captures") is no capture, not an outage (default fetcher)', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async () => new Response('', { status: 200 });
  try {
    const errs = [];
    assert.deepEqual(await FAF.listCaptureTimestamps('https://example.com/a', { onError: (e) => errs.push(e) }), []);
    assert.equal(await FAF.latestCaptureTimestamp('https://example.com/a', { onError: (e) => errs.push(e) }), null);
    assert.deepEqual(errs, []);
  } finally { globalThis.fetch = real; }
});

// BRO-9097 (2026-12-11): the nightly's ARCHIVE strategy went 199/201 rate_limited (learned 60s gap, 90s queue cap).
// A snapshot read or exact index lookup the limiter refuses is asked once through the capped proxy lane.
const RL = require('./archive-rate-limiter.js');
const SNAP = 'https://web.archive.org/web/20230325103818id_/https://www.newyorker.com/goings-on-about-town/theatre/sticks-bones';
const CDXQ = 'https://web.archive.org/cdx/search/cdx?url=https%3A%2F%2Fexample.com%2Fa&output=json&fl=timestamp&filter=statuscode:200&collapse=digest&limit=4';

test('snapshotProxyApplies: only Wayback snapshot reads, own cap, off under test unless the cap is set', () => {
  const env = { ARCHIVE_SNAPSHOT_PROXY_DAILY_CAP: '10' };
  assert.equal(RL.snapshotProxyApplies(SNAP, { env }), true);
  assert.equal(RL.snapshotProxyApplies('https://web.archive.org/web/20230325103818/https://x.com/a', { env }), true);
  assert.equal(RL.snapshotProxyApplies(CDXQ, { env }), false, 'an index query is the exact-lookup lane, not this one');
  assert.equal(RL.snapshotProxyApplies('https://example.com/web/20230325103818id_/x', { env }), false);
  assert.equal(RL.snapshotProxyApplies(SNAP, { env: { ARCHIVE_SNAPSHOT_PROXY_DAILY_CAP: '0' } }), false);
  assert.equal(RL.snapshotProxyApplies(SNAP, { env: { NODE_TEST_CONTEXT: '1' } }), false);
  assert.equal(RL.proxyDailyCap({}, RL.WAYBACK_SNAPSHOT_LANE), RL.SNAPSHOT_PROXY_DAILY_CAP_DEFAULT);
});

async function withRefusingArchive(fn) {
  const os = await import('node:os'); const fs = await import('node:fs'); const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faf-proxy-'));
  const saved = { ...process.env }; const real = globalThis.fetch;
  Object.assign(process.env, { ARCHIVE_RATE_DIR: dir, ARCHIVE_SNAPSHOT_PROXY_DAILY_CAP: '5', ARCHIVE_PROXY_DAILY_CAP: '5', ARCHIVE_RATE_WAYBACK_GAP_MS: '0', ARCHIVE_RATE_BACKOFF_BASE_MS: '1', ARCHIVE_RATE_BACKOFF_MAX_MS: '1' });
  globalThis.fetch = async () => new Response('Too Many Requests', { status: 429 });
  // every test injects fetchViaProxy: a unit test never pays a live proxy call
  try { return await fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); globalThis.fetch = real; for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); }
}

test('a refused snapshot read is answered through the snapshot proxy lane (own cap file)', async () => {
  await withRefusingArchive(async (dir) => {
    const asked = [];
    const r = await FAF.archiveFetch(SNAP, { fetchViaProxy: async (u, o) => { asked.push([u, o.fallbackFrom]); return { content: '<html>Sticks and Bones review ' + 'text '.repeat(200) + '</html>', status: 200 }; } });
    assert.equal(r.status, 200);
    assert.match(await r.text(), /Sticks and Bones/);
    assert.deepEqual(asked, [[SNAP, 'wayback-snapshot-proxy']]);
    const fs = await import('node:fs');
    assert.equal(JSON.parse(fs.readFileSync(`${dir}/${RL.WAYBACK_SNAPSHOT_LANE}.proxy.json`, 'utf8')).used, 1);
  });
});

test('a proxy miss keeps the ORIGINAL rate_limited error (non-evidence), marked proxyTried', async () => {
  await withRefusingArchive(async () => {
    await assert.rejects(FAF.archiveFetch(SNAP, { fetchViaProxy: async () => null }), (e) => e.rateLimited === true && e.proxyTried === true && /rate_limited/.test(e.message));
  });
});

// BRO-9244: Dec 13 nightly, 20/24 ARCHIVE rate_limited rows were theguardian.com / womanaroundtown.com, whose CDX IA
// refuses with 403 "This type of CDX query requires authorization". The proxy relayed it opaquely as SB's HTTP 500, so the
// row stayed rate_limited (retry forever). Asked transparently, IA's own 403 is the typed blocked route.
const IA_AUTH_403 = '<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 3.2 Final//EN">\n<title>403 Forbidden</title>\n<h1>Forbidden</h1>\n<p>This type of CDX query requires authorization.</p>';
test('a refused CDX lookup that IA answers 403 "requires authorization" through the proxy is archive_auth_required, not rate_limited', async () => {
  await withRefusingArchive(async () => {
    const opts = [];
    await assert.rejects(FAF.archiveFetch(CDXQ, { fetchViaProxy: async (u, o) => { opts.push(o); return { content: '', status: 403, targetBody: IA_AUTH_403 }; } }), (e) => e.authRequired === true && !e.rateLimited && /archive_auth_required/.test(e.message));
    assert.equal(opts.length, 1, 'one ask, no retry');
    assert.equal(opts[0].transparentStatus, true, 'the index lane asks transparently so IA\'s own status comes back');
    // a relayed non-auth target status is still a proxy miss: the ORIGINAL rate_limited error stands
    await assert.rejects(FAF.archiveFetch(CDXQ, { fetchViaProxy: async () => ({ content: '', status: 503, targetBody: 'Service Unavailable' }) }), (e) => e.rateLimited === true && e.proxyTried === true);
    // the ARCHIVE strategy turns it into the route-exhaustion reason, not the retry-forever one
    const GS = require('./gap-strategies.js');
    const RE = require('./gap-route-exhaustion.js');
    const deps = { ...GS.defaultDeps(), listCaptureTimestamps: (url, o) => FAF.listCaptureTimestamps(url, { ...o, fetchJson: async (u) => { const r = await FAF.archiveFetch(u, { fetchViaProxy: async () => ({ content: '', status: 403, targetBody: IA_AUTH_403 }) }); return JSON.parse(await r.text()); } }) };
    const out = await GS.archive({ url: 'https://www.theguardian.com/stage/jun/torch-song-trilogy-review' }, deps);
    assert.equal(out.outcome, 'non_evidence');
    assert.match(out.reason, /^archive_unavailable: archive_auth_required\b/);
    assert.ok(RE.ARCHIVE_REFUSED_RE.test(out.reason), 'route exhaustion counts it as a refused archive route');
  });
});

// BRO-9328: Dec 14 nightly, 7/16 ARCHIVE rate_limited rows were womanaroundtown.com, whose CDX IA answers 403 with an
// empty body (site excluded). Direct that is "CDX HTTP 403"; relayed it must be the same refused route, not rate_limited.
test('a refused CDX lookup that IA answers with a bare 403 through the proxy is CDX HTTP 403, counted by route exhaustion', async () => {
  await withRefusingArchive(async () => {
    const r = await FAF.archiveFetch(CDXQ, { fetchViaProxy: async () => ({ content: '', status: 403, targetBody: '' }) });
    assert.equal(r.status, 403);
    const GS = require('./gap-strategies.js');
    const RE = require('./gap-route-exhaustion.js');
    const deps = { ...GS.defaultDeps(), listCaptureTimestamps: (url, o) => FAF.listCaptureTimestamps(url, { ...o, fetchJson: async (u) => { const x = await FAF.archiveFetch(u, { fetchViaProxy: async () => ({ content: '', status: 403, targetBody: '' }) }); if (!x.ok) throw new Error(`CDX HTTP ${x.status}`); return JSON.parse(await x.text()); } }) };
    const out = await GS.archive({ url: 'https://www.womanaroundtown.com/sections/playing-around/saint-joan-not-much/' }, deps);
    assert.equal(out.outcome, 'non_evidence');
    assert.match(out.reason, /^archive_unavailable: CDX HTTP 403\b/);
    assert.ok(RE.ARCHIVE_REFUSED_RE.test(out.reason), 'route exhaustion counts it as a refused archive route');
  });
});

test('an exact index lookup relayed with IA\'s upstream_error auth envelope is archive_auth_required, never rows', async () => {
  await withRefusingArchive(async () => {
    const env = '{"code":"upstream_error","message":"status_code=403"}';
    await assert.rejects(FAF.archiveFetch(CDXQ, { fetchViaProxy: async () => ({ content: env, status: 200 }) }), (e) => e.authRequired === true);
    const r = await FAF.archiveFetch(CDXQ, { fetchViaProxy: async () => ({ content: '[["timestamp"],["20230325103818"]]', status: 200 }) });
    assert.deepEqual(JSON.parse(await r.text()), [['timestamp'], ['20230325103818']]);
  });
});


test('ship-check: an empty relayed index body or an IA error page snapshot stays non-evidence, never "no capture"', async () => {
  await withRefusingArchive(async () => {
    await assert.rejects(FAF.archiveFetch(CDXQ, { fetchViaProxy: async () => ({ content: '', status: 200 }) }), (e) => e.rateLimited === true && e.proxyTried === true);
    await assert.rejects(FAF.archiveFetch(SNAP, { fetchViaProxy: async () => ({ content: '<html>short</html>', status: 200 }) }), (e) => e.rateLimited === true);
    const chrome = '<html><head><title>Wayback Machine</title></head><body>' + 'x'.repeat(2000) + '</body></html>';
    await assert.rejects(FAF.archiveFetch(SNAP, { fetchViaProxy: async () => ({ content: chrome, status: 200 }) }), (e) => e.rateLimited === true);
    const errs = [];
    // and through the strategy's listing: a refused + empty-relayed listing is an outage (onError), not archive_empty
    const saved = globalThis.fetch;
    assert.deepEqual(await FAF.listCaptureTimestamps('https://example.com/a', { onError: (e) => errs.push(e), fetchJson: async (u) => JSON.parse((await (await FAF.archiveFetch(u, { fetchViaProxy: async () => ({ content: '', status: 200 }) })).text()) || '[]') }), []);
    assert.equal(errs.length, 1);
    globalThis.fetch = saved;
  });
});
