import './shows-json-empty-fixture.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { rebuildExcludedOutlets, filterCensus, dropEarlierRunEntries } = require('./census-rebuild-exclusions.js');
const { censusVerdict } = require('./review-census.js');

const show = { id: 'x-2026', title: 'X', category: 'broadway', openingDate: '2026-01-01', status: 'open' };
function dir(files) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cre-'));
  for (const [n, o] of Object.entries(files)) fs.writeFileSync(path.join(d, n), JSON.stringify(o));
  return d;
}
const good = { outletId: 'nyt', showId: 'x-2026', fullText: 'x'.repeat(3000), contentTier: 'complete', url: 'https://e.com/a' };

test('wrongProduction-only outlet is excluded; includable and empty outlets are not', () => {
  const d = dir({
    'cititour--a.json': { ...good, outletId: 'cititour', wrongProduction: true },
    'nyt--b.json': good,
  });
  const ex = rebuildExcludedOutlets('x-2026', show, { dir: d });
  assert.deepEqual([...ex.keys()], ['cititour']);
  assert.equal(rebuildExcludedOutlets('x-2026', show, { dir: '/nonexistent' }).size, 0);
});

test('outlet with one excluded and one includable file stays in the census', () => {
  const d = dir({
    'cititour--a.json': { ...good, outletId: 'cititour', wrongProduction: true },
    'cititour--b.json': { ...good, outletId: 'cititour', url: 'https://e.com/b' },
  });
  assert.equal(rebuildExcludedOutlets('x-2026', show, { dir: d }).size, 0);
});

test('censusVerdict no longer reports excluded outlets as missing', () => {
  const census = { hadAnySource: true, count: 3, sourcesPresent: ['bww'], entries: [
    { outletId: 'nyt' }, { outletId: 'cititour' }, { outletId: 'nydailynews' } ] };
  const before = censusVerdict(census, new Set(['nyt']));
  assert.equal(before.missing.length, 2);
  const after = censusVerdict(filterCensus(census, new Map([['cititour', { urls: new Set() }], ['nydailynews', { urls: new Set() }]])), new Set(['nyt']));
  assert.equal(after.missing.length, 0);
  assert.equal(after.verdict, 'complete');
});

test('content-excluded outlet stays a gap when the census url is a different article', () => {
  const d = dir({ 'cititour--a.json': { ...good, outletId: 'cititour', wrongProduction: true, url: 'https://c.com/old' } });
  const ex = rebuildExcludedOutlets('x-2026', show, { dir: d });
  const census = { hadAnySource: true, count: 2, entries: [
    { outletId: 'cititour', url: 'https://c.com/new' }, { outletId: 'nyt', url: 'https://n.com/1' } ] };
  assert.equal(filterCensus(census, ex).entries.length, 2);
  const same = { ...census, entries: [{ outletId: 'cititour', url: 'http://www.c.com/old/?utm_x=1' }, census.entries[1]] };
  assert.deepEqual(filterCensus(same, ex).entries.map((e) => e.outletId), ['nyt']);
});

test('syndication copy drops its own url; -london variant matches; emptied census stays complete', () => {
  const d = dir({ 'timeout-london--a.json': { ...good, outletId: 'timeout-london', knownSyndicationSecondary: true, wrongShow: true, url: 'https://t.com/a' } });
  const ex = rebuildExcludedOutlets('x-2026', show, { dir: d });
  assert.equal(ex.size, 1);
  const census = { hadAnySource: true, count: 1, entries: [{ outletId: 'timeout', url: 'https://t.com/a' }] };
  const f = filterCensus(census, ex);
  assert.equal(f.entries.length, 0);
  assert.equal(censusVerdict(f, new Set()).verdict, 'complete');
});

test('distinct query-string articles stay distinct; unreadable sibling keeps the outlet', () => {
  const d = dir({ 'a--x.json': { ...good, outletId: 'a', wrongShow: true, url: 'https://A.com/Review?id=old&utm_source=x' } });
  const ex = rebuildExcludedOutlets('x-2026', show, { dir: d });
  const mk = (url) => ({ hadAnySource: true, count: 1, entries: [{ outletId: 'a', url }] });
  assert.equal(filterCensus(mk('https://a.com/Review?id=new'), ex).entries.length, 1);
  assert.equal(filterCensus(mk('http://www.a.com/Review/?id=old'), ex).entries.length, 0);
  fs.writeFileSync(path.join(d, 'a--bad.json'), '{ truncated');
  assert.equal(rebuildExcludedOutlets('x-2026', show, { dir: d }).size, 0);
});

test('BRO-10048: a notice already live on an earlier run of the same title is not a gap of this run', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cre-runs-'));
  const put = (id, f, o) => { fs.mkdirSync(path.join(root, id), { recursive: true }); fs.writeFileSync(path.join(root, id, f), JSON.stringify(o)); };
  const old = { id: 'x-2022', title: 'X', category: 'broadway', openingDate: '2022-10-18', status: 'closed' };
  const now = { ...show, previewsStartDate: '2025-12-10' };
  const shows = [now, old, { ...old, id: 'y-2022', title: 'X: Part Two' }];
  const file = (o) => ({ ...good, showId: 'x-2022', publishDate: 'October 20th, 2022', ...o });
  put('x-2022', 'nyt--a.json', file({ url: 'https://www.e.com/old/' }));
  put('x-2022', 'variety--b.json', file({ outletId: 'variety', url: 'https://e.com/near', publishDate: '2025-12-01' }));
  put('x-2022', 'vulture--c.json', file({ outletId: 'vulture', url: 'https://e.com/hidden', wrongProduction: true }));
  put('y-2022', 'timeout--d.json', file({ outletId: 'timeout', url: 'https://e.com/other-title' }));
  const entries = ['old', 'near', 'hidden', 'other-title', 'unknown'].map((u) => ({ outletId: u, url: `https://e.com/${u}` })).concat({ outletId: 'no-url' });
  const census = { hadAnySource: true, count: entries.length, entries };
  const left = (s, list = shows) => dropEarlierRunEntries(census, s, list, { root }).entries.map((e) => e.outletId);
  assert.deepEqual(left(now), ['near', 'hidden', 'other-title', 'unknown', 'no-url']);
  // A run whose reviews this page inherits keeps its notices in the census.
  assert.equal(left({ ...now, priorRuns: [{ openingDate: '2022-10-18', closingDate: '2023-01-21' }] }).length, entries.length);
  assert.equal(left({ ...now, priorRuns: [{ openingDate: '2022-10-18', closingDate: '2023-01-21', inheritReviews: false }] }).length, entries.length - 1);
  // An id-only link (no dates) carries reviews too, and says so only through the sibling entry.
  assert.equal(left({ ...now, priorRuns: ['x-2022'] }).length, entries.length);
  assert.equal(dropEarlierRunEntries(census, now, undefined, { root }), census);
  // Two sources, one per run: the outlet stays, pointed at this run's review, whichever source came last.
  const one = (es) => dropEarlierRunEntries({ hadAnySource: true, count: es.length, entries: es }, now, shows, { root });
  for (const url of ['https://e.com/old', 'https://e.com/new']) {
    const both = one([{ outletId: 'nyt', url, urls: ['https://e.com/new', 'https://e.com/old'] }]);
    assert.equal(both.entries[0].url, 'https://e.com/new');
  }
  // Nothing left but the old run: no census yet, never "complete".
  assert.equal(censusVerdict(one([{ outletId: 'nyt', url: 'https://e.com/old', urls: ['https://e.com/old'] }]), new Set()).verdict, 'no-census-yet');
});

test('BRO-10048: both census sites of the coverage audit pass the show list to the earlier-run filter', () => {
  const src = fs.readFileSync(new URL('../audit-opening-night-coverage.js', import.meta.url), 'utf8');
  assert.equal(src.match(/dropEarlierRunEntries\(filterCensus\([^;]*\), show, shows\);/g)?.length, 2);
  assert.match(src, /computeShowCells\(show, reviews, [^;]*breakerCtx, shows\);/);
});
