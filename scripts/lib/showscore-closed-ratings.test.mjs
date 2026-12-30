// BRO-10023 (reader feedback #1261 Beetlejuice, #1262 Suffs, #1263 Marjorie Prime).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  findScorelessClosedShows, findUnsettledClosedRatings, readBeforeCorrection, findRatedWithoutPage, pickClosedRatingRechecks, closedRatingBacklog, CLOSED_RATING_LIMIT,
} = require('./showscore-gap-detector.js');

const NOW = Date.parse('2026-12-28T00:00:00Z');
const page = (slug) => `https://www.show-score.com/broadway-shows/${slug}`;
const closed = (id, over = {}) => ({ id, title: id, status: 'closed', category: 'broadway', openingDate: '2024-04-18', closingDate: '2025-01-05', ...over });
const rated = (over = {}) => ({ sources: { showScore: { score: 85, reviewCount: 194, ...over } } });

test('an older production with its own page is queued although a newer one exists (Beetlejuice 2019)', () => {
  const old = closed('beetlejuice-2019', { title: 'Beetlejuice', openingDate: '2019-04-25', closingDate: '2020-03-10' });
  const newer = closed('beetlejuice-2025', { title: 'Beetlejuice', openingDate: '2025-10-08', closingDate: '2026-01-03' });
  const ids = (urls) => findScorelessClosedShows([old, newer], urls, {}, NOW).map((h) => h.id);
  assert.deepEqual(ids({ [old.id]: page('beetlejuice-broadway') }), [old.id]);
  // One page mapped to both is nobody's evidence.
  assert.deepEqual(ids({ [old.id]: page('beetlejuice-broadway'), [newer.id]: `${page('beetlejuice-broadway')}/` }), []);
});

test('a closed show whose rating was never re-read after the run is due (Suffs, Marjorie Prime)', () => {
  const s = closed('suffs-2024');
  const urls = { [s.id]: page('suffs-broadway') };
  const ids = (rec, show = s) => findUnsettledClosedRatings([show], urls, { [s.id]: rec }, NOW).map((h) => h.id);
  assert.deepEqual(ids(rated()), [s.id], 'no lastUpdated: from before the stamp');
  assert.deepEqual(ids(rated({ lastUpdated: '2025-01-20T00:00:00Z' })), [s.id], 'read before ratings settled');
  assert.deepEqual(ids(rated({ lastUpdated: '2025-06-01T00:00:00Z' })), [], 're-read since');
  assert.deepEqual(ids(rated(), { ...s, status: 'open' }), [], 'open shows have the weekly run');
  assert.deepEqual(ids(rated(), { ...s, closingDate: '2026-12-20' }), [], 'just closed: wait until it settles');
  assert.deepEqual(ids({ sources: { showScore: null } }), [], 'no rating is the other queue');
  // No closing date on file: a reading two months after opening may be mid-run.
  assert.deepEqual(ids(rated({ lastUpdated: '2024-07-01T00:00:00Z' }), { ...s, closingDate: null }), [s.id]);
});

test('a rating read before its page was corrected is due, however settled (Putnam 2025, BRO-10185)', () => {
  const s = closed('putnam-2025', { closingDate: '2026-10-11' });
  const urls = { [s.id]: page('putnam-new-world-stages') };
  const at = Date.parse('2027-01-05T00:00:00Z');
  const ids = (lastUpdated, correctedAt) => findUnsettledClosedRatings([s], urls, { [s.id]: rated({ lastUpdated }) }, at, correctedAt).map((h) => h.id);
  assert.deepEqual(ids('2026-12-28T23:21:16Z', {}), [], 'settled, never corrected');
  assert.deepEqual(ids('2026-12-28T23:21:16Z', { [s.id]: '2026-12-30' }), [s.id]);
  assert.deepEqual(ids('2026-12-30T08:00:00Z', { [s.id]: '2026-12-30' }), [s.id], 'same day: cannot tell, read once more');
  assert.deepEqual(ids('2026-12-31T00:01:00Z', { [s.id]: '2026-12-30' }), [s.id], 'a run that began on the old map and ended past midnight');
  assert.deepEqual(ids('2026-12-31T08:00:00Z', { [s.id]: '2026-12-30' }), [], 're-read since');
  // A fruitless try on the old page does not make the new one wait a month.
  const pick = (tried) => pickClosedRatingRechecks(findUnsettledClosedRatings([s], urls, { [s.id]: { ...rated({ lastUpdated: '2026-12-28T00:00:00Z' }), showScoreLastAttempted: tried } }, at, { [s.id]: '2026-12-30' }), at);
  assert.deepEqual(pick('2026-12-29T00:00:00Z'), [s.id]);
  assert.deepEqual(pick('2027-01-02T00:00:00Z'), []);
  const hit = findUnsettledClosedRatings([s], urls, { [s.id]: { ...rated({ lastUpdated: '2026-12-28T00:00:00Z' }), showScoreRecheckAt: '2026-12-29T00:00:00Z' } }, at, { [s.id]: '2026-12-30' })[0];
  assert.equal(hit.lastPick, null, 'nor hold it at the back of the queue');
  assert.deepEqual(closedRatingBacklog([s], urls, { [s.id]: rated({ lastUpdated: '2026-12-28T23:21:16Z' }) }, at, { [s.id]: '2026-12-30' }).stale, [s.id]);
});

test('a right page with no ratings yet clears only a rating read before the correction', () => {
  assert.equal(readBeforeCorrection({ lastUpdated: '2026-12-28T00:00:00Z' }, '2026-12-30'), true);
  assert.equal(readBeforeCorrection({}, '2026-12-30'), true, 'undated: from before the stamp existed');
  assert.equal(readBeforeCorrection({ lastUpdated: '2026-12-31T08:00:00Z' }, '2026-12-30'), false);
  assert.equal(readBeforeCorrection({ lastUpdated: '2026-12-28T00:00:00Z' }, undefined), false, 'never corrected');
  const src = readFileSync(new URL('../scrape-show-score-audience.js', import.meta.url), 'utf8');
  const branch = src.slice(src.indexOf('if (noRatingsYet) {'));
  assert.match(branch.slice(0, 700), /readBeforeCorrection\(stored, [^\n]*dropWrongProductionShowScoreSource\(show/);
});

test('a closed rating with no page to re-read joins the page search', () => {
  const s = closed('suffs-2024');
  const ids = (urls, rec, show = s) => findRatedWithoutPage([show], urls, { [s.id]: rec }, {}, NOW).map((h) => h.id);
  assert.deepEqual(ids({}, rated()), [s.id]);
  assert.deepEqual(ids({ [s.id]: page('suffs-broadway') }, rated()), [], 'has a page: the re-read queue owns it');
  assert.deepEqual(ids({}, rated({ lastUpdated: '2025-06-01T00:00:00Z' })), [], 'already final');
  assert.deepEqual(ids({}, { sources: {} }), [], 'no rating: findUnmappedShows owns it');
});

test('rechecks: untried first, a fruitless try waits a month, batch is capped', () => {
  const h = (id, over = {}) => ({ id, category: 'off-broadway', openingDate: '2024-01-01', lastAttempt: null, ...over });
  assert.deepEqual(pickClosedRatingRechecks([h('ob'), h('bway', { category: 'broadway' }), h('recent', { lastAttempt: '2026-12-20T00:00:00Z' }), h('old', { lastAttempt: '2026-10-01T00:00:00Z' })], NOW), ['bway', 'ob', 'old']);
  // A page whose fetch keeps failing goes to the back instead of holding a slot every week.
  assert.deepEqual(pickClosedRatingRechecks([h('dead', { category: 'broadway', lastPick: '2026-12-21T00:00:00Z' }), h('fresh')], NOW, 1), ['fresh']);
  assert.equal(pickClosedRatingRechecks(Array.from({ length: 200 }, (_, i) => h(`s${i}`)), NOW).length, CLOSED_RATING_LIMIT);
});

test('the health check warns only when the queue is not draining', () => {
  const shows = Array.from({ length: 2 * CLOSED_RATING_LIMIT + 1 }, (_, i) => closed(`s${i}`));
  const urls = Object.fromEntries(shows.map((s) => [s.id, page(s.id)]));
  const buzz = Object.fromEntries(shows.map((s) => [s.id, rated()]));
  assert.equal(closedRatingBacklog(shows, urls, buzz, NOW).warn, true);
  buzz.s0.showScoreLastAttempted = '2026-12-20T00:00:00Z';
  const b = closedRatingBacklog(shows, urls, buzz, NOW);
  assert.equal(b.warn, false);
  assert.equal(b.stale.length, shows.length);
});

test("a show with no page of its own does not keep a sibling production's rating (Cats, London 2026)", () => {
  const { planWrongProductionPurge, applyWrongProductionPurge } = require('./show-score-wrong-production.js');
  const bway = closed('cats-2016', { title: 'Cats', openingDate: '2016-07-31', closingDate: '2017-12-30' });
  const london = { id: 'cats-off-west-end-2026', title: 'Cats', status: 'open', category: 'off-west-end', openingDate: '2026-06-01' };
  const showsById = { [bway.id]: bway, [london.id]: london };
  const make = (count) => ({ shows: {
    [bway.id]: { sources: { showScore: { score: 81, reviewCount: 3450 } } },
    [london.id]: { combinedScore: 81, sources: { showScore: { score: 81, reviewCount: count } } },
  } });
  const plan = (audienceBuzz, urls = { [bway.id]: page('cats-broadway') }, by = showsById) => planWrongProductionPurge({ urlData: { shows: urls }, audienceBuzz, showsById: by });
  const buzz = make(3442);
  const hits = plan(buzz);
  assert.deepEqual(hits.map((h) => h.showId), [london.id]);
  applyWrongProductionPurge(hits, { urlData: { shows: {} }, audienceBuzz: buzz, showsById });
  assert.equal(buzz.shows[london.id].sources.showScore ?? null, null);
  assert.equal(buzz.shows[bway.id].sources.showScore.reviewCount, 3450);
  assert.deepEqual(plan(make(900)), [], 'different numbers are its own');
  assert.deepEqual(plan(make(3442), { [bway.id]: page('cats-broadway'), [london.id]: page('cats-london') }), [], 'a show with its own page is re-read instead');
  const noDates = { ...showsById, [bway.id]: { ...bway, category: 'off-west-end', closingDate: null } };
  assert.deepEqual(plan(make(3442), undefined, noDates), [], 'an unknown closing date proves nothing');
  // A return engagement of one production shares the page (Waitress 2016 and 2021).
  const back = { ...bway, id: 'cats-2019', openingDate: '2019-01-01', closingDate: '2019-06-01' };
  assert.deepEqual(plan({ shows: { [bway.id]: make(1).shows[bway.id], [back.id]: { sources: { showScore: { score: 81, reviewCount: 3442 } } } } }, undefined, { [bway.id]: bway, [back.id]: back }), []);
});
