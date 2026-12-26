import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { repeatRateByScript, isBilledSerp, parseLedger } = createRequire(import.meta.url)('./scraper-spend-audit.js');

const row = (ts, o = {}) => ({ ts, provider: 'scrapingdog', script: 'a.js', showId: 's1', qh: 'h1', credits: 5, ...o });

test('same show+qh inside the window counts as a repeat', () => {
  const r = repeatRateByScript([row('2026-12-20T00:00:00Z'), row('2026-12-20T05:00:00Z')]);
  assert.equal(r['a.js'].calls, 2);
  assert.equal(r['a.js'].repeats, 1);
  assert.equal(r['a.js'].repeatCredits, 5);
  assert.equal(r['a.js'].repeatRate, 0.5);
});
test('outside the window is not a repeat', () => {
  const r = repeatRateByScript([row('2026-12-20T00:00:00Z'), row('2026-12-22T00:00:00Z')]);
  assert.equal(r['a.js'].repeats, 0);
});
test('different show or hash is not a repeat; unsorted input handled', () => {
  const r = repeatRateByScript([row('2026-12-20T02:00:00Z', { showId: 's2' }), row('2026-12-20T01:00:00Z'), row('2026-12-20T03:00:00Z', { qh: 'h2' })]);
  assert.equal(r['a.js'].repeats, 0);
});
test('repeats across scripts are attributed to the later caller', () => {
  const r = repeatRateByScript([row('2026-12-20T00:00:00Z'), row('2026-12-20T01:00:00Z', { script: 'b.js' })]);
  assert.equal(r['b.js'].repeats, 1);
  assert.equal(r['a.js'].repeats, 0);
});
test('rows without qh, free, null-credit, bad ts or non-SD rows are ignored', () => {
  assert.equal(isBilledSerp(row('x', { qh: undefined })), false);
  assert.equal(isBilledSerp(row('x', { credits: 0 })), false);
  assert.equal(isBilledSerp(row('x', { credits: null })), false);
  assert.equal(isBilledSerp(row('x', { provider: 'brightdata' })), false);
  assert.deepEqual(repeatRateByScript([row('not-a-date')]), {});
});
test('failed (success:false) calls neither count as repeats nor start a repeat window', () => {
  const r = repeatRateByScript([row('2026-12-20T00:00:00Z', { success: false }), row('2026-12-20T01:00:00Z')]);
  assert.equal(r['a.js'].calls, 1);
  assert.equal(r['a.js'].repeats, 0);
});
test('parseLedger skips malformed lines and counts them', () => {
  const { rows, badLines } = parseLedger('{"a":1}\n{broken\n\n{"b":2}\n');
  assert.equal(rows.length, 2);
  assert.equal(badLines, 1);
});
