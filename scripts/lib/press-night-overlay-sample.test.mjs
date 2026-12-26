// BRO-8474: the press-night probe must count reviews the live-score overlay serves.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { overlayReviews, mergeReviews, fetchOverlayReviews } = require('./press-night-overlay-sample.js');

const SHOW = 'fly-you-fools-off-west-end-2026';
const rev = (outlet, criticName) => ({ outlet, criticName, reviewScore: 87, tier: 2, url: 'https://x/' + outlet, publishDate: '2026-11-28' });
const kill = { schema: 1, enabled: true };
const NOW = Date.parse('2026-11-28T23:00:00Z');
const pointer = { schema: 1, shows: { [SHOW]: { v: 'abc', at: NOW - 60000 } } };
const payload = { schema: 1, showId: SHOW, v: 'abc', reviews: [rev('British Theatre Guide', 'Rebecca Clifton')] };

test('overlay review is decoded to the probe shape', () => {
  assert.deepEqual(overlayReviews({ showId: SHOW, kill, pointer, payload, nowMs: NOW }), [
    { critic: 'Rebecca Clifton', outlet: 'British Theatre Guide', score: 87, tier: 2, url: 'https://x/British Theatre Guide', date: '2026-11-28' },
  ]);
});

test('serves nothing when kill switch off, no entry, version mismatch, tombstone', () => {
  assert.deepEqual(overlayReviews({ showId: SHOW, kill: { schema: 1, enabled: false }, pointer, payload }), []);
  assert.deepEqual(overlayReviews({ showId: SHOW, kill, pointer: { schema: 1, shows: {} }, payload }), []);
  assert.deepEqual(overlayReviews({ showId: SHOW, kill, pointer, payload: { ...payload, v: 'zzz' } }), []);
  assert.deepEqual(overlayReviews({ showId: SHOW, kill, pointer, payload: { ...payload, tombstone: true } }), []);
  assert.deepEqual(overlayReviews({ showId: SHOW, kill: null, pointer: null, payload: null }), []);
});

test('merge adds only reviews the static JSON lacks', () => {
  const st = [{ outlet: 'The Reviews Hub', critic: 'Jane Darcy' }, { outlet: 'British Theatre Guide', critic: 'rebecca clifton' }];
  const merged = mergeReviews(st, [{ outlet: 'british theatre guide', critic: 'Rebecca Clifton' }, { outlet: 'Beyond the Curtain', critic: null }]);
  assert.equal(merged.length, 3);
  assert.equal(merged[2].outlet, 'Beyond the Curtain');
});

test('stale overlay entry (older than the deploy backstop + margin) is ignored so a later removal shows as a drop', () => {
  const old = { schema: 1, shows: { [SHOW]: { v: 'abc', at: NOW - 5 * 3600 * 1000 } } };
  assert.deepEqual(overlayReviews({ showId: SHOW, kill, pointer: old, payload, nowMs: NOW }), []);
});

test('fetch wrapper: reads kill+pointer+payload; no base URL or 404 gives []', async () => {
  const files = { 'kill.json': kill, 'p.json': pointer, [`s/${SHOW}.abc.json`]: payload };
  const fetchImpl = async (url) => {
    const p = String(url).split('/live-scores/')[1].split('?')[0];
    return files[p] ? { ok: true, status: 200, json: async () => files[p] } : { ok: false, status: 404 };
  };
  assert.equal((await fetchOverlayReviews(SHOW, 'https://p.supabase.co', { fetchImpl, nowMs: NOW })).length, 1);
  assert.deepEqual(await fetchOverlayReviews(SHOW, '', { fetchImpl }), []);
  assert.deepEqual(await fetchOverlayReviews('other-show', 'https://p.supabase.co', { fetchImpl, nowMs: NOW }), []);
  assert.deepEqual(await fetchOverlayReviews(SHOW, 'https://p.supabase.co', { fetchImpl: async () => ({ ok: false, status: 404 }) }), []);
});

test('a fetch error (not a 404) throws after one retry, so the probe records a failed sample, not a drop', async () => {
  let calls = 0;
  await assert.rejects(fetchOverlayReviews(SHOW, 'https://p.supabase.co', { fetchImpl: async () => { calls++; throw new Error('boom'); } }), /overlay fetch failed/);
  assert.ok(calls >= 2);
  await assert.rejects(fetchOverlayReviews(SHOW, 'https://p.supabase.co', { fetchImpl: async () => ({ ok: false, status: 503 }) }), /overlay fetch failed/);
});

test('future-dated entry is ignored; kill switch off skips the payload fetch', async () => {
  const fut = { schema: 1, shows: { [SHOW]: { v: 'abc', at: NOW + 3600000 } } };
  assert.deepEqual(overlayReviews({ showId: SHOW, kill, pointer: fut, payload, nowMs: NOW }), []);
  const urls = [];
  const fetchImpl = async (url) => { urls.push(String(url)); const p = String(url).split('/live-scores/')[1].split('?')[0]; return { ok: true, status: 200, json: async () => (p === 'kill.json' ? { schema: 1, enabled: false } : pointer) }; };
  assert.deepEqual(await fetchOverlayReviews(SHOW, 'https://p.supabase.co', { fetchImpl, nowMs: NOW }), []);
  assert.ok(!urls.some((u) => u.includes('/s/')));
});

test('HTTP 400 is absence only when the body says not found', async () => {
  const mk = (body) => async () => ({ ok: false, status: 400, text: async () => body });
  assert.deepEqual(await fetchOverlayReviews(SHOW, 'https://p.supabase.co', { fetchImpl: mk('{"error":"Bucket not found"}') }), []);
  await assert.rejects(fetchOverlayReviews(SHOW, 'https://p.supabase.co', { fetchImpl: mk('Invalid Compact JWS') }), /overlay fetch failed/);
});

test('a thrown overlay fetch is a failed sample in the real runProbe/applySample, not a drop', async () => {
  const lib = require('./press-night-record.js');
  const rec = lib.emptyRecord({ showId: SHOW, night: '2026-11-28', market: 'west-end', embargoAt: '2026-11-28T21:00:00Z', embargoSource: 'manual', intervalMin: 5 });
  const live = [{ outlet: 'BTG', critic: 'Rebecca', tier: 2, date: '2026-11-28' }];
  lib.applySample(rec, { at: '2026-11-28T22:00:00Z', reviews: live });
  lib.applySample(rec, { at: '2026-11-28T22:05:00Z', reviews: null }); // overlay fetch threw
  lib.applySample(rec, { at: '2026-11-28T22:10:00Z', reviews: live });
  assert.equal(rec.probe.failedSamples, 1);
  assert.equal((rec.dropped || []).length, 0);
});

// Class guard: the probe script must call the overlay reader, and both probe steps must pass the
// base URL, or the probe silently goes back to grading deploy time instead of reader-visible time.
test('probe script uses the overlay and both probe workflow steps pass the base URL', () => {
  const script = fs.readFileSync(new URL('../press-night-record.js', import.meta.url), 'utf8');
  assert.match(script, /fetchOverlayReviews\(showId/);
  const wf = fs.readFileSync(new URL('../../.github/workflows/press-night-probe.yml', import.meta.url), 'utf8');
  const steps = wf.split(/\n      - name: /).filter((s) => /--probe --until/.test(s));
  assert.equal(steps.length, 2);
  for (const s of steps) assert.match(s, /LIVE_SCORES_BASE_URL: \$\{\{ secrets\.NEXT_PUBLIC_SUPABASE_URL \}\}/);
});
