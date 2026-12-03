// BRO-8455: unit tests for the US city-hub live-data checks. Run: node --test scripts/lib/us-local-hub-audit.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const A = require('./us-local-hub-audit.js');

const hub = { localOnly: true, market: 'regional', category: 'regional', status: 'open', openingDate: '2026-11-01' };

test('roundupExcerpts fails a URL-less nyc-theatre excerpt on a regional row, not a flagged or URL one', () => {
  const showById = { r: { id: 'r', ...hub }, b: { id: 'b', category: 'broadway', market: 'broadway' } };
  const files = [
    { showId: 'r', file: 'tw.json', data: { url: null, source: 'nyc-theatre', nycTheatreExcerpt: 'x' } },
    { showId: 'r', file: 'flag.json', data: { url: null, source: 'nyc-theatre', nycTheatreExcerpt: 'x', wrongProduction: true } },
    { showId: 'r', file: 'own.json', data: { url: 'https://x.org/r', source: 'nyc-theatre' } },
    { showId: 'b', file: 'bway.json', data: { url: null, source: 'nyc-theatre', nycTheatreExcerpt: 'x' } },
  ];
  assert.deepEqual(A.roundupExcerpts(files, showById).fail, ['r/tw.json']);
});

test('openRuns fails an open hub run with no closing date or source', () => {
  const r = A.openRuns([{ id: 'a', ...hub }, { id: 'b', ...hub, closingDate: '2026-12-20', closingDateSource: 'bww' }, { id: 'c', ...hub, closingDateSource: 'estimated' }], '2026-12-02');
  assert.deepEqual(r.fail.map((x) => x.split(' ')[0]), ['a']);
});

test('nonPro fails new rows at a pro:false company and only warns on legacy ones', () => {
  const r = A.nonPro([
    { id: 'new', ...hub, venue: 'OnWord Theatre, San Diego, CA', discoveredAt: A.NONPRO_GUARD_DATE },
    { id: 'old', ...hub, venue: 'OnWord Theatre, San Diego, CA', discoveredAt: '2026-11-02' },
    { id: 'pro', ...hub, venue: 'The Old Globe, San Diego, CA', discoveredAt: '2026-12-01' },
  ]);
  assert.equal(r.fail.length, 1); assert.match(r.fail[0], /^new /);
  assert.equal(r.warn.length, 1); assert.match(r.warn[0], /^old /);
});

test('deadSeasonPages warns on a theatre whose pages all read 0 rows', () => {
  const r = A.deadSeasonPages([{ city: 'san-diego', today: '2026-12-02', pageStats: [
    { theatre: "Lamb's Players Theatre", url: 'https://www.lambsplayers.org/shows', read: 0, kept: 0 },
    { theatre: 'Cygnet Theatre', url: 'https://www.cygnettheatre.com/shows/', read: 3, kept: 2 },
  ] }]);
  assert.equal(r.warn.length, 1); assert.match(r.warn[0], /Lamb's/);
  assert.equal(r.fail.length, 0);
});
