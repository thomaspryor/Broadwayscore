// BRO-8455: unit tests for the US city-hub live-data checks. Run: node --test scripts/lib/us-local-hub-audit.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const A = require('./us-local-hub-audit.js');

const hub = { localOnly: true, market: 'regional', category: 'regional', status: 'open', openingDate: '2026-11-01' };

test('roundupExcerpts fails a URL-less nyc-theatre excerpt on a regional row only the roundup guard excludes', () => {
  const showById = { r: { id: 'r', ...hub }, b: { id: 'b', category: 'broadway', market: 'broadway' } };
  const files = [
    { showId: 'r', file: 'tw.json', data: { url: null, source: 'nyc-theatre', nycTheatreExcerpt: 'x' } },
    { showId: 'r', file: 'flag.json', data: { url: null, source: 'nyc-theatre', nycTheatreExcerpt: 'x', wrongProduction: true } },
    { showId: 'r', file: 'own.json', data: { url: 'https://x.org/r', source: 'nyc-theatre' } },
    { showId: 'b', file: 'bway.json', data: { url: null, source: 'nyc-theatre', nycTheatreExcerpt: 'x' } },
  ];
  // stub for review-guards' canonical predicate: the flagged file is already excluded by the rebuild on its own
  const includable = (data) => !data.wrongProduction;
  assert.deepEqual(A.roundupExcerpts(files, showById, includable).fail, ['r/tw.json']);
});

test('openRuns fails an open hub run with no closing date or source', () => {
  const r = A.openRuns([{ id: 'a', ...hub }, { id: 'b', ...hub, closingDate: '2026-12-20', closingDateSource: 'bww' }, { id: 'c', ...hub, closingDateSource: 'estimated' }], '2026-12-02');
  assert.deepEqual(r.fail.map((x) => x.split(' ')[0]), ['a']);
});

test('nonPro fails new rows at a pro:false company and only warns on legacy ones', () => {
  const r = A.nonPro([
    { id: 'new', ...hub, venue: 'OnStage Playhouse, Chula Vista, CA', discoveredAt: A.NONPRO_GUARD_DATE },
    { id: 'old', ...hub, venue: 'OnStage Playhouse, Chula Vista, CA', discoveredAt: '2026-11-02' },
    { id: 'pro', ...hub, venue: 'The Old Globe, San Diego, CA', discoveredAt: '2026-12-01' },
  ]);
  assert.equal(r.fail.length, 1); assert.match(r.fail[0], /^new /);
  assert.equal(r.warn.length, 1); assert.match(r.warn[0], /^old /);
});

test('deadSeasonPages warns on kept-0 theatres, lists errored pages apart, and flags missing or stale reports', () => {
  const r = A.deadSeasonPages([{ city: 'boston', today: '2026-12-02', pageStats: [
    { theatre: "Lamb's Players Theatre", url: 'https://www.lambsplayers.org/shows', read: 0, kept: 0 },
    { theatre: 'Greater Boston Stage Company', url: 'https://www.greaterbostonstage.org/shows', read: 4, kept: 0 },
    { theatre: 'Cygnet Theatre', url: 'https://www.cygnettheatre.com/shows/', read: 3, kept: 2 },
    { theatre: 'Huntington Theatre Company', url: 'https://www.huntingtontheatre.org/season/', read: 0, kept: 0, error: 'failed' },
  ] }, { city: 'old', today: '2026-12-01' }, { city: 'sd', today: '2026-11-01', pageStats: [] }], { today: '2026-12-02' });
  assert.equal(r.fail.length, 0);
  assert.ok(r.warn.some((w) => /Lamb's Players Theatre kept 0 rows/.test(w)));
  assert.ok(r.warn.some((w) => /Greater Boston Stage Company kept 0 rows \(4 read\)/.test(w)));
  assert.ok(r.warn.some((w) => /Huntington Theatre Company season page errored/.test(w)));
  assert.ok(!r.warn.some((w) => /Huntington.*kept 0/.test(w)));
  assert.ok(!r.warn.some((w) => /Cygnet/.test(w)));
  assert.ok(r.warn.some((w) => /^old: .*no pageStats/.test(w)));
  assert.ok(r.warn.some((w) => /^sd: .*stale/.test(w)));
});
