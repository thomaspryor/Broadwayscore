'use strict';
/**
 * App ranked-list feeds (BRO-9116): the builders behind
 * public/data/box-office-mobile.json and audience-buzz-mobile.json.
 * require()s the real builders and the real page ranking functions (§15);
 * fixtures only, so it runs in the blocking batch. The real-data parity check
 * is tests/unit/mobile-collections-live.test.js.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

require('module').createRequire(__filename)('tsx/cjs');
const { buildBoxOfficeMobile, BOX_OFFICE_MOBILE_VERSION } = require('../../src/lib/mobile-box-office.ts');
const { buildAudienceBuzzMobile, AUDIENCE_BUZZ_MOBILE_VERSION } = require('../../src/lib/mobile-audience-buzz.ts');
const { MIN_WE_AUDIENCE_REVIEWS, MIN_BW_AUDIENCE_REVIEWS } = require('../../src/lib/audience-buzz-rows.ts');

const ROOT = path.join(__dirname, '..', '..');
const show = (slug, title, status, extra = {}) => ({ id: `${slug}-id`, slug, title, status, images: { thumbnail: `/images/shows/${slug}/thumbnail.webp` }, ...extra });

test('box office: this week ranks open and closed shows by gross; previews and no-gross shows are left out', () => {
  const shows = [show('a', 'A', 'open'), show('b', 'B', 'closed'), show('c', 'C', 'previews'), show('d', 'D', 'open')];
  const grosses = {
    a: { thisWeek: { gross: 1000.4, grossPrevWeek: 900, capacity: 98.76, capacityPrevWeek: 97, atp: 120.6, attendance: 8000 }, allTime: { gross: 5, performances: 1 } },
    b: { thisWeek: { gross: 2000, grossPrevWeek: null, capacity: null, capacityPrevWeek: null, atp: null, attendance: null }, allTime: { gross: 50, performances: 2 } },
    c: { thisWeek: { gross: 9999 }, allTime: { gross: 1 } },
    d: { thisWeek: null, allTime: { gross: null } },
  };
  const out = buildBoxOfficeMobile({ shows, grossesFor: (s) => grosses[s], weekEnding: '12/6/2026', lastUpdated: 'x', generatedAt: 'g' });
  assert.equal(out.v, BOX_OFFICE_MOBILE_VERSION);
  assert.equal(out.generatedAt, 'g');
  assert.equal(out.weekEnding, '12/6/2026');
  assert.deepEqual(out.week.map((r) => r[0]), ['b', 'a']);
  assert.deepEqual(out.week[1], ['a', 'A', '/images/shows/a/thumbnail.webp', 1000, 900, 98.8, 97, 121, 8000]);
  assert.deepEqual(out.allTime.map((r) => r[0]), ['b', 'a', 'c']);
});

test('box office: all-time lists a title once (two productions of one title, BRO-5012) and stops at 10', () => {
  const shows = [show('chicago-1975', 'Chicago', 'closed'), show('chicago', 'Chicago ', 'open')];
  for (let i = 0; i < 12; i++) shows.push(show(`s${i}`, `S${i}`, 'closed'));
  const gross = { 'chicago-1975': 900, chicago: 1000 };
  shows.forEach((s, i) => { if (!(s.slug in gross)) gross[s.slug] = 10 + i; });
  const out = buildBoxOfficeMobile({ shows, grossesFor: (s) => ({ allTime: { gross: gross[s], performances: 1 } }), weekEnding: '', lastUpdated: '', generatedAt: '' });
  assert.equal(out.allTime.length, 10);
  assert.equal(out.allTime[0][0], 'chicago');
  assert.ok(!out.allTime.some((r) => r[0] === 'chicago-1975'));
});

test('box office: the image path mapper is applied (the generator adds ?v=)', () => {
  const out = buildBoxOfficeMobile({
    shows: [show('a', 'A', 'open')], grossesFor: () => ({ thisWeek: { gross: 1 }, allTime: { gross: 1 } }),
    weekEnding: '', lastUpdated: '', generatedAt: '', imagePath: (p) => `${p}?v=1`,
  });
  assert.equal(out.week[0][2], '/images/shows/a/thumbnail.webp?v=1');
});

test('audience buzz: open shows only, page review bar per market, best first, West End only (no Off-West End)', () => {
  const src = (n) => ({ showScore: { score: 80, reviewCount: n } });
  const bw = [show('x', 'X', 'open', { category: 'broadway' }), show('y', 'Y', 'open', { category: 'broadway' }), show('z', 'Z', 'closed', { category: 'broadway' }), show('thin', 'Thin', 'open', { category: 'broadway' })];
  const we = [show('w1', 'W1', 'open', { category: 'west-end' }), show('ow', 'OW', 'open', { category: 'off-west-end' }), show('w2', 'W2', 'open', { category: 'west-end' })];
  const buzz = {
    'x-id': { combinedScore: 80.4, sources: src(100) }, 'y-id': { combinedScore: 91, sources: src(100) },
    'z-id': { combinedScore: 99, sources: src(100) }, 'thin-id': { combinedScore: 99, sources: src(MIN_BW_AUDIENCE_REVIEWS - 1) },
    'w1-id': { combinedScore: 70, sources: src(MIN_WE_AUDIENCE_REVIEWS) }, 'ow-id': { combinedScore: 99, sources: src(500) },
    'w2-id': { combinedScore: 95, sources: src(MIN_WE_AUDIENCE_REVIEWS - 1) },
  };
  const out = buildAudienceBuzzMobile({ broadwayShows: bw, westEndShows: we, buzzFor: (id) => buzz[id], lastUpdated: 'l', generatedAt: 'g' });
  assert.equal(out.v, AUDIENCE_BUZZ_MOBILE_VERSION);
  assert.deepEqual(out.nyc.rows.map((r) => r[0]), ['y', 'x']);
  assert.deepEqual(out.nyc.rows[0], ['y', 'Y', '/images/shows/y/thumbnail.webp', 91, 'A+', 100]);
  assert.equal(out.nyc.reviews, 200);
  assert.deepEqual(out.westEnd.rows.map((r) => r[0]), ['w1']);
});

test('the web pages call the shared ranking functions (no inline copy to drift from the app feed)', () => {
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  assert.match(read('src/app/box-office/page.tsx'), /thisWeekRows\(allShows, getShowGrosses\)/);
  assert.match(read('src/app/box-office/page.tsx'), /allTimeLeaderRows\(allShows, getShowGrosses\)/);
  assert.match(read('src/app/audience-buzz/page.tsx'), /audienceBuzzRows\(allShows, getAudienceBuzz, MIN_BW_AUDIENCE_REVIEWS\)/);
  const we = read('src/app/west-end/audience-buzz/page.tsx');
  assert.match(we, /westEndBuzzShows\(getWestEndShows\(\)\)/);
  assert.match(we, /audienceBuzzRows\(allShows, getAudienceBuzz, MIN_WE_AUDIENCE_REVIEWS\)/);
});

test('both feeds are gitignored and generated on both CI prebuild paths, warn-only', () => {
  const gi = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8');
  assert.match(gi, /^public\/data\/box-office-mobile\.json$/m);
  assert.match(gi, /^public\/data\/audience-buzz-mobile\.json$/m);
  const sh = fs.readFileSync(path.join(ROOT, 'scripts/prebuild.sh'), 'utf8');
  assert.match(sh, /node scripts\/generate-mobile-collections\.js \\\n\s+\|\| echo '::warning::/);
  const fast = sh.slice(sh.indexOf('if [ "$SKIP_HEAVY_PREBUILD" = "true" ]'), sh.indexOf('exit 0', sh.indexOf('if [ "$SKIP_HEAVY_PREBUILD" = "true" ]')));
  assert.match(fast, /^\s+generate_mobile_collections$/m, 'fast path');
  const full = sh.slice(sh.indexOf('# Full prebuild'));
  assert.match(full, /^generate_mobile_collections$/m, 'full path');
});
