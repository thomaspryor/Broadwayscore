import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
const require = createRequire(import.meta.url);
const { readPages, judgePages, recordTexts, lastChange, googleText, knownWork } = require('./recent-changes.js');
const { NEXT, whatNext } = require('./ceo-dashboard/insights.js');

const SITE = 'https://broadwayscorecard.com';
const html = (t, d) => `<title>${t}</title><meta name="description" content="${d}"/>`;
const site = (pages) => async (url) => ({ ok: !!pages[url.slice(SITE.length)], text: async () => pages[url.slice(SITE.length)] });
// 40 ordinary pages at position 5 with a 4% click rate, and one far under it.
const row = (p, clicks, impressions) => ({ keys: [`q ${p}`, `${SITE}${p}`], clicks, impressions, position: 5 });
const weak = '/show/weak';
const qp = [...Array.from({ length: 40 }, (_, i) => row(`/show/s${i}`, 40, 1000)), row(weak, 8, 2500)];
const run = (o) => judgePages({ q: async () => [], qp, lastFinal: '2026-12-25', today: '2026-12-28', fetchImpl: site({ [weak]: html('Weak Reviews', 'About Weak.') }), ...o });
const known = (log, o = {}) => ({ [weak]: { t: 'weak reviews', d: 'about weak', first: '2026-11-01', seen: '2026-12-27', log, ...o } });

test('a page changed 6 days ago is reported as changed, never recommended (the Dec 28 email)', async () => {
  const r = await run({ texts: known([['2026-12-22', 'd']]) });
  assert.deepEqual(r.under, []);
  assert.equal(r.early.length, 1);
  assert.equal(r.early[0].changedOn, '2026-12-22');
  assert.equal(r.early[0].judgeOn, '2027-01-10');
});

test('a change nobody logged is found by reading the page itself', async () => {
  const r = await run({ texts: known([], { t: 'old title' }) });
  assert.deepEqual(r.under, []);
  assert.equal(r.early[0].changedOn, '2026-12-28');
});

test('an unchanged weak page is still recommended', async () => {
  const r = await run({ texts: known([]) });
  assert.equal(r.under[0].page, SITE + weak);
  assert.equal(r.under[0].changedOn, undefined);
});

test('a page we cannot vouch for is never recommended: no record, a new record, or a page that did not load', async () => {
  for (const texts of [null, undefined, {}]) { const r = await run({ texts }); assert.deepEqual(r.under, []); assert.deepEqual(r.unsure, [{ page: SITE + weak, judgeOn: '2027-01-14' }]); }
  const young = await run({ texts: known([], { first: '2026-12-20' }) });
  assert.deepEqual([young.under, young.unsure[0].judgeOn], [[], '2027-01-06']);
  const down = await run({ texts: known([]), fetchImpl: async () => { throw new Error('timeout'); } });
  assert.deepEqual([down.under, down.unsure], [[], [{ page: SITE + weak, judgeOn: null }]]);
});

test('once there are 14 days, a changed page is judged on the days since the change only', async () => {
  const texts = known([['2026-12-08', 't']]); let asked;
  const q = (clicks) => async (b) => { asked = b; return [row(weak, clicks, 2000)]; };
  const fixed = await run({ texts, q: q(80) });
  assert.deepEqual([fixed.under, fixed.early], [[], []], 'the change worked');
  assert.equal(asked.startDate, '2026-12-11'); assert.equal(asked.dimensionFilterGroups[0].filters[0].expression, SITE + weak);
  const still = await run({ texts, q: q(3) });
  const thin = await run({ texts, q: async () => [row(weak, 10, 300)] });
  assert.deepEqual([thin.under, thin.early[0].judgeOn], [[], null], 'too few searches since the change is not "fixed"');
  const down = await run({ texts, q: async () => { throw new Error('Search Console 503'); } });
  assert.deepEqual([down.under, down.early.length], [[], 1], 'one failed look-up does not lose the rest');
  assert.equal(still.under[0].clicks, 3); assert.equal(still.under[0].changedOn, '2026-12-08'); assert.equal(still.under[0].since, '2026-12-11');
});

test('what the site writes by itself is not a rewrite; a new wording is', () => {
  const read = (t, d) => ({ [weak]: googleText(html(t, d)) });
  const first = (a, b) => { const s = recordTexts(recordTexts({}, read(...a), '2026-12-01'), read(...b), '2026-12-02'); return lastChange(s, weak); };
  const T = 'Weak Reviews: Rave 85/100 | Broadway Scorecard';
  assert.equal(first(['Weak Reviews: Positive 84/100 | Broadway Scorecard', 'Weak earns positive reviews: 84/100 from 9 critics. In Previews at Booth. A long story of a...'], [T, 'Critics rave about Weak: 85/100 from 10 reviews. Now Playing at Booth. A long story of...']), null);
  assert.equal(first([T, 'Reviews of Weak. Now in Boston (Colonial) through Dec 4.'], [T, 'Reviews of Weak. Now in Tampa (Straz) through Jan 14.']), null);
  assert.equal(first([T, 'x'], ['Weak Nashville Tryout Reviews: Rave 85/100 | Broadway Scorecard', 'x']), '2026-12-02');
  assert.equal(first(['Weak Reviews | Broadway Scorecard', 'x'], ['Weak Review Scores | Broadway Scorecard', 'x']), '2026-12-02');
  assert.equal(first([T, 'Read critic reviews for Weak. In Previews at Booth.'], [T, 'Read critic reviews for Weak. Its Nashville tryout scored 84/100 from 6 critics. In Previews at Booth.']), '2026-12-02', 'the Dec 22 Dolly change');
  const s = recordTexts(known([['2026-12-03', 't']]), { [weak]: null }, '2026-12-28');
  assert.equal(lastChange(s, weak), '2026-12-03', 'a page that did not load keeps its record');
});

test('the latest of several rewrites counts, and slow pages are left unknown instead of using up the time', async () => {
  assert.equal(lastChange(known([['2026-12-10', 't'], ['2026-12-22', 'd'], ['2026-12-26', 'd'], ['2026-12-30', 'd']]), weak), '2026-12-30');
  assert.deepEqual(await readPages(['/a', '/b'], { limitMs: -1, fetchImpl: async () => { throw new Error('must not be called'); } }), { '/a': null, '/b': null });
});

test('changes made before the daily reading began are known', () => {
  const p = '/show/dolly-an-original-musical';
  assert.equal(lastChange({}, p), '2026-12-22');
  assert.equal(lastChange(recordTexts({}, { [p]: { t: 'a', d: 'b' } }, '2026-12-29'), p), '2026-12-22');
});

test('a standing recommendation waits while a fix is new, then says it was tried', () => {
  const work = [{ rec: 'return', date: '2026-12-18', days: 42, what: 'the weekly email' }]; const rec = { id: 'return', title: 'T', text: 'x.' };
  assert.equal(knownWork(rec, '2026-12-28', work), null);
  assert.equal(knownWork(rec, '2027-01-29', work).text, 'x. Already tried: the weekly email, since December 18. That alone was not enough.');
  assert.deepEqual(knownWork({ id: 'other' }, '2026-12-28', work), { id: 'other' });
  assert.equal(knownWork(null, '2026-12-28', work), null);
});

test('class guard: every owner report gets weak pages through judgePages, and every dashboard idea through knownWork', () => {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
  const files = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name === 'node_modules' ? [] : files(path.join(d, e.name))) : /\.(js|mjs)$/.test(e.name) && !/\.test\./.test(e.name) ? [path.join(d, e.name)] : []));
  const users = files(root).filter((f) => /\bclickShortfall\(/.test(fs.readFileSync(f, 'utf8'))).map((f) => path.relative(root, f)).sort();
  // gsc-search-context.js is a look-up tool that prints raw rows and recommends nothing.
  assert.deepEqual(users, ['gsc-search-context.js', 'lib/gsc-context.js', 'lib/recent-changes.js']);
  assert.ok(NEXT.length >= 6);
  const cohorts = [{ from: '2026-12-01', to: '2026-12-15', size: 100, d7: 10, whole: false }];
  const ctx = { m: { today: '2026-12-28', accounts: { cohorts }, customers: { market28: [] }, shows: { marketViewers: {}, low: [] }, funnel: { sellers: {}, tapsTotal: 0 } }, aux: {}, scores: {} };
  assert.ok(NEXT.map((f) => f(ctx)).some((r) => r && r.id === 'return'), 'the numbers alone would suggest it');
  assert.deepEqual(whatNext(ctx), [], 'but the saved-shows email went live on December 18');
});
