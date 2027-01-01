// LIVE-DATA-LANE: reads data/shows.json, data/grosses.json, data/audience-buzz.json data/show-schedules.json, data/todaytix-showtimes.json (untracked core data) through src/lib. Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
'use strict';
/**
 * App ranked-list feeds (BRO-9116) on real data: the rows
 * scripts/generate-mobile-collections.js writes are, in order, the rows the
 * /box-office, /audience-buzz and /west-end/audience-buzz pages render, and
 * each feed fits the 30 KB gzip first-download budget. require()s the real
 * generator and page functions (§15).
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');

const { buildCollections, buildWhatsPlayingFeed, buildTripFeed, trimTripFile, sizes } = require('../../scripts/generate-mobile-collections.js');
const { getBroadwayShows, getShowById, getWestEndShows } = require('../../src/lib/data-core.ts');
const { getShowGrosses } = require('../../src/lib/data-grosses.ts');
const { getAudienceBuzz } = require('../../src/lib/data-audience.ts');
const { thisWeekRows, allTimeLeaderRows } = require('../../src/lib/box-office-this-week.ts');
const { audienceBuzzRows, westEndBuzzShows, MIN_BW_AUDIENCE_REVIEWS, MIN_WE_AUDIENCE_REVIEWS } = require('../../src/lib/audience-buzz-rows.ts');

const BUDGET_GZIP = 30_720;
const out = buildCollections({ generatedAt: '2026-01-01T00:00:00.000Z' });
const box = out['box-office-mobile.json'];
const buzz = out['audience-buzz-mobile.json'];
const slugs = (rows) => rows.map((r) => r.show.slug);

test('box office rows match the /box-office page, in order', () => {
  const shows = getBroadwayShows();
  assert.ok(box.week.length > 10, `expected a full week, got ${box.week.length}`);
  assert.deepEqual(box.week.map((r) => r[0]), slugs(thisWeekRows(shows, getShowGrosses)));
  assert.deepEqual(box.allTime.map((r) => r[0]), slugs(allTimeLeaderRows(shows, getShowGrosses)));
  for (let i = 1; i < box.week.length; i++) assert.ok(box.week[i - 1][3] >= box.week[i][3], `week gross order at ${i}`);
  assert.match(box.weekEnding, /\d/);
});

test('audience buzz rows match /audience-buzz and /west-end/audience-buzz, in order', () => {
  assert.ok(buzz.nyc.rows.length > 10 && buzz.westEnd.rows.length > 10);
  assert.deepEqual(buzz.nyc.rows.map((r) => r[0]), slugs(audienceBuzzRows(getBroadwayShows(), getAudienceBuzz, MIN_BW_AUDIENCE_REVIEWS)));
  assert.deepEqual(buzz.westEnd.rows.map((r) => r[0]), slugs(audienceBuzzRows(westEndBuzzShows(getWestEndShows()), getAudienceBuzz, MIN_WE_AUDIENCE_REVIEWS)));
  for (const m of [buzz.nyc, buzz.westEnd]) {
    for (let i = 1; i < m.rows.length; i++) assert.ok(m.rows[i - 1][3] >= m.rows[i][3], `score order at ${i}`);
  }
});

test('each feed has v and generatedAt and fits the 30 KB gzip budget', () => {
  for (const [name, payload] of Object.entries(out)) {
    assert.equal(typeof payload.v, 'number', name);
    assert.equal(payload.generatedAt, '2026-01-01T00:00:00.000Z', name);
    const { gzip } = sizes(JSON.stringify(payload));
    assert.ok(gzip <= BUDGET_GZIP, `${name}: ${gzip} B gzip > ${BUDGET_GZIP}`);
  }
});

test("what's playing feed is the page's own index, both markets, inside the budget (BRO-9637)", () => {
  const { getWhatsPlayingData } = require('../../src/lib/whats-playing-data.ts');
  const { index } = buildWhatsPlayingFeed({ generatedAt: '2026-01-01T00:00:00.000Z' });
  assert.equal(index.v, 1);
  assert.deepEqual(index.indexes, getWhatsPlayingData().indexes);
  for (const market of ['broadway', 'off-broadway']) {
    const ix = index.indexes[market];
    assert.ok(ix.ids.length > 5, `${market}: ${ix.ids.length} shows`);
    assert.ok(Object.values(ix.days).some((d) => d.p.length > 0), `${market}: some day has a performance`);
  }
  const { gzip } = sizes(JSON.stringify(index));
  assert.ok(gzip <= BUDGET_GZIP, `${gzip} B gzip > ${BUDGET_GZIP}`);
});

test('trip planner feed: one file per city, best reviewed first, no city mixed in, inside the budget (BRO-10206)', () => {
  const { index, files } = buildTripFeed({ generatedAt: new Date().toISOString() });
  assert.deepEqual(index.cities.map((c) => c.slug), ['new-york', 'london']);
  const london = new Set(['west-end', 'off-west-end']);
  for (const [city, file] of files) {
    assert.deepEqual(file.index.ids, file.shows.map((s) => s.id), `${city}: rows and index agree`);
    assert.ok(file.shows.length > 50, `${city}: ${file.shows.length} shows`);
    assert.ok(file.shows.every((s) => london.has(s.category) === (city === 'london')), `${city}: only its own shows`);
    // A score public on few reviews prints but never ranks, so it sits among the unscored shows (BRO-10437).
    const ranked = file.shows.filter((s) => !getShowById(s.id)?.scorePublic);
    for (let i = 1; i < ranked.length; i++) assert.ok((ranked[i - 1].score ?? -1) >= (ranked[i].score ?? -1), `${city}: score order at ${i}`);
    const lastRanked = file.shows.findLastIndex((s) => s.score != null && !getShowById(s.id)?.scorePublic);
    assert.ok(file.shows.every((s, i) => i > lastRanked || !getShowById(s.id)?.scorePublic), `${city}: a score on few reviews never outranks a ranked show`);
    assert.ok(Object.values(file.index.days).some((d) => d.p.length > 5), `${city}: some day has performances`);
    const gzip = sizes(JSON.stringify(index)).gzip + sizes(JSON.stringify(file)).gzip;
    assert.ok(gzip <= BUDGET_GZIP, `${city}: ${gzip} B gzip > ${BUDGET_GZIP}`);
  }
});

test('trip planner feed: a file over the budget loses its far days, never its shows or the next two months (BRO-10206)', () => {
  const { files } = buildTripFeed({ generatedAt: new Date().toISOString() });
  const file = files.get('london');
  const full = sizes(JSON.stringify(file)).gzip;
  // The most it will ever drop, so the target below holds whatever today's listings are.
  const least = trimTripFile(file, 1);
  const floor = sizes(JSON.stringify(least)).gzip;
  const limit = Math.ceil((full + floor) / 2);
  const cut = trimTripFile(file, limit);
  assert.ok(sizes(JSON.stringify(cut)).gzip <= limit);
  assert.ok(floor === full || cut.index.last < file.index.last);
  assert.ok(Object.keys(cut.index.days).every((d) => d <= cut.index.last));
  assert.equal(cut.shows.length, file.shows.length);
  const near = new Date(Date.now() + 50 * 86400000).toISOString().slice(0, 10);
  assert.ok(least.index.last === file.index.last || least.index.last > near, 'near days stay');
  assert.deepEqual(trimTripFile(file, full), file);
});
