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
