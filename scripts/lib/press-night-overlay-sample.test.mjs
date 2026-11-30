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
const pointer = { schema: 1, shows: { [SHOW]: { v: 'abc' } } };
const payload = { schema: 1, showId: SHOW, v: 'abc', reviews: [rev('British Theatre Guide', 'Rebecca Clifton')] };

test('overlay review is decoded to the probe shape', () => {
  assert.deepEqual(overlayReviews({ showId: SHOW, kill, pointer, payload }), [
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

test('fetch wrapper: reads kill+pointer+payload; any failure or missing base URL gives []', async () => {
  const files = { 'kill.json': kill, 'p.json': pointer, [`s/${SHOW}.abc.json`]: payload };
  const fetchImpl = async (url) => {
    const p = String(url).split('/live-scores/')[1].split('?')[0];
    return files[p] ? { ok: true, json: async () => files[p] } : { ok: false, status: 404 };
  };
  assert.equal((await fetchOverlayReviews(SHOW, 'https://p.supabase.co', { fetchImpl })).length, 1);
  assert.deepEqual(await fetchOverlayReviews(SHOW, '', { fetchImpl }), []);
  assert.deepEqual(await fetchOverlayReviews(SHOW, 'https://p.supabase.co', { fetchImpl: async () => { throw new Error('boom'); } }), []);
  assert.deepEqual(await fetchOverlayReviews('other-show', 'https://p.supabase.co', { fetchImpl }), []);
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
