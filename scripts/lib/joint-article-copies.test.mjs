// BRO-10468: one article reviews several shows; each of them gets its review. All text here is made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { makeTmpDir } = require('./tmpdir-for-tests.js');
const { useShowsFixture } = require('./shows-json-fixture.js');
// Everything under test gets its shows passed in; the fixture keeps the modules' own catalogue reads off live data.
process.on('exit', useShowsFixture([{ id: 'cake-heist-off-broadway-2026', title: 'Cake Heist!', category: 'off-broadway', status: 'open' }]));
const { findRunLineHeadings, runLineSpans } = require('./run-line-headings.js');
const { planMultiShowFanout, applyMultiShowFanoutToFile } = require('./multi-show-review-fanout.js');
const { jointArticleShows } = require('./joint-article-copies.js');
const { sweepRecentJointArticles, sliceOf, sliceForRun, OLDER_SLICES } = require('./recent-joint-sweep.js');
const { countRoundupShows, decideFiling } = require('./outlet-item-filing.js');
const { isFeedStale, sitemapYearsDone } = require('./outlet-listing-helpers.js');

const show = (id, title, venue, people, over = {}) => ({
  id, title, venue, category: 'off-broadway', status: 'open', previewsStartDate: '2026-12-01', openingDate: '2026-12-10', closingDate: '2027-01-03',
  creativeTeam: [{ name: people[0], role: 'Playwright' }], cast: people.slice(1).map((name) => ({ name, role: 'Performer' })), ...over,
});
const CAKE = show('cake-heist-off-broadway-2026', 'Cake Heist!', 'Dockside Playhouse', ['Mina Orlov', 'Pat Duarte', 'Lou Hart']);
const MOLE = show('the-polite-mole-off-broadway-2026', 'The Polite Mole', 'Dockside Playhouse', ['Ines Calder', 'Theo Brandt', 'Rae Kimble']);
const LAMP = show('lamplighters-wake-off-broadway-2026', "Lamplighter's Wake", 'Annex Theater', ['Oona Rusk', 'Sid Farrow', 'Nell Abbott']);
const OTHER = show('glass-orchard-off-broadway-2026', 'The Glass Orchard', 'Hill Theater', ['Dev Marsh']);
const SHOWS = [CAKE, MOLE, LAMP, OTHER];
const fill = (who, n = 12) => Array.from({ length: n }, (_, i) => `The evening moves quickly and ${who} finds a fresh joke in scene ${i + 1} while the audience leans in.`).join(' ');

test('billing lines in the three layouts are read as headings', () => {
  const caps = `Intro words here.CAKE HEIST!Small Hours at Dockside PlayhouseThrough January 2 ${fill('Duarte')} THE POLITE MOLESmall Hours at Dockside PlayhouseThrough January 3 ${fill('Brandt')}`;
  assert.deepEqual(findRunLineHeadings(caps).map((h) => h.title), ['CAKE HEIST!', 'THE POLITE MOLE']);
  const dated = `Intro.\n\nCake Heist! Through January 2, 2027 at Dockside Playhouse ( 15 Pier Street)\n\n${fill('Duarte')}\n\nThe Polite Mole.\n\nThrough January 3 on Broadway at MTC’s Samuel J. Friedman Theatre (261 West)\n\n${fill('Brandt')}`;
  assert.deepEqual(findRunLineHeadings(dated).map((h) => h.title), ['Cake Heist!', 'The Polite Mole']);
  const bylined = `Intro.\n\nCake Heist!\n\nBy Ann Critic\n\n**** / ***** (four out of five stars)\n\n${fill('Duarte')}\n\nThe Polite Mole\n\nBy JK Critic\n\n***/***** (three stars out of five)\n\n${fill('Brandt')}`;
  assert.deepEqual(findRunLineHeadings(bylined).map((h) => h.title), ['Cake Heist!', 'The Polite Mole']);
  assert.deepEqual(findRunLineHeadings(`A single review. Through January 3 at Dockside Playhouse (15 Pier)`), [], 'one billing line is an ordinary review');
});

test('two billing lines back to back share the section below them', () => {
  const t = 'AAAA one. BBBB two. Shared text about both. CCCC three. More.';
  const heads = [{ at: 0, end: 10 }, { at: 10, end: 19 }, { at: t.indexOf('CCCC'), end: t.indexOf('CCCC') + 11 }];
  const [a, b, c] = runLineSpans(t, heads);
  assert.deepEqual([a.start, a.end], [b.start, b.end]);
  assert.equal(c.start, heads[2].at);
});

test('a column with billing lines is cut into one section per show, the byline never read as a show', () => {
  const text = `Two shows this week.\n\nCake Heist!\n\nBy Ann Critic\n\n****/***** (four stars out of five)\n\n${fill('Duarte')}\n\nThe Polite Mole\n\nBy JK Critic\n\n***/***** (three stars out of five)\n\n${fill('Brandt')}`;
  const plan = planMultiShowFanout({ showId: CAKE.id, url: 'https://x.test/a', publishDate: '2026-12-20', fullText: text, isMultiShowReview: true }, SHOWS, { ownShowId: CAKE.id });
  assert.ok(plan, 'planned');
  assert.deepEqual(plan.otherSections.map((s) => s.showId), [MOLE.id]);
  assert.ok(plan.ownSection.sectionText.includes('Duarte') && !plan.ownSection.sectionText.includes('Brandt'));
});

test('a title with a mark or a digit in front still gets its section', () => {
  const late = show('6-40-a-night-train-off-broadway-2026', '6:40 - A Night Train', 'Annex Theater', ['Sid Farrow']);
  const text = `Three shows this week.\n\nCake Heist! . Through January 2, 2027 at the Dockside Playhouse ( 15 Pier Street)\n\n${fill('Duarte')}\n\nThe Polite Mole . Through January 3 at The Dockside Playhouse ( 15 Pier Street)\n\n${fill('Brandt')}\n\n6:40 A Night Train . Through January 17, 2027 at the Annex Theater ( 9 Side Street)\n\n${fill('Farrow')}`;
  const plan = planMultiShowFanout({ showId: MOLE.id, url: 'https://x.test/b', publishDate: '2026-12-20', fullText: text, isMultiShowReview: true }, [...SHOWS, late], { ownShowId: MOLE.id });
  assert.deepEqual(plan.otherSections.map((s) => s.showId).sort(), [late.id, CAKE.id].sort());
  assert.ok(!plan.ownSection.sectionText.includes('6:40'), 'the next title stays out of this section');
});

const JOINT_URL = 'https://mag.test/2026/12/cake-heist-the-polite-mole-theater-reviews';
// The two shows are discussed in turn, paragraph by paragraph: nothing to cut at.
const JOINT = Array.from({ length: 8 }, (_, i) => (i % 2
  ? `In The Polite Mole, Theo Brandt digs in beside Rae Kimble, and turn ${i} by Ines Calder asks what Cake Heist! only jokes about. ${fill('Brandt', 2)}`
  : `Cake Heist! gives Pat Duarte and Lou Hart a safe to crack, and Mina Orlov's turn ${i} answers The Polite Mole at every step. ${fill('Duarte', 2)}`)).join('\n\n');
const jointRecord = (over = {}) => ({
  showId: CAKE.id, outletId: 'mag', outlet: 'Mag', criticName: 'Ann Critic', url: JOINT_URL, publishDate: '2026-12-20', fullText: JOINT, contentTier: 'complete', ...over,
});

test('an uncut article counts for another show only on its address, its run, its title and its people', (t) => {
  const ids = (d, shows = SHOWS) => jointArticleShows(d, shows, CAKE.id).map((s) => s.id);
  assert.deepEqual(ids(jointRecord()), [MOLE.id]);
  assert.deepEqual(ids(jointRecord({ url: 'https://mag.test/2026/12/cake-heist-review' })), [], 'address names one show');
  assert.deepEqual(ids(jointRecord({ publishDate: '2024-12-20' })), [], 'outside the run');
  assert.deepEqual(ids(jointRecord({ fullText: JOINT.replace(/The Polite Mole/g, 'the other piece') })), [], 'title not printed');
  assert.deepEqual(ids(jointRecord({ fullText: JOINT.replace(/Theo Brandt|Rae Kimble|Ines Calder/g, 'someone') })), [], 'none of its people, house unnamed');
  assert.deepEqual(ids(jointRecord({ isNonReview: true })), [], 'already ruled on');
});

function corpus(t, records) {
  const dir = makeTmpDir(t, 'joint-');
  for (const r of records) {
    fs.mkdirSync(path.join(dir, r.showId), { recursive: true });
    fs.writeFileSync(path.join(dir, r.showId, 'mag--ann-critic.json'), JSON.stringify(r));
  }
  return dir;
}
const read = (dir, id) => JSON.parse(fs.readFileSync(path.join(dir, id, 'mag--ann-critic.json'), 'utf8'));

test('the whole article is filed under the other show, both marked as one joint review', (t) => {
  const dir = corpus(t, [jointRecord()]);
  const r = applyMultiShowFanoutToFile(path.join(dir, CAKE.id, 'mag--ann-critic.json'), { shows: SHOWS, reviewTextsDir: dir });
  assert.equal(r.strategy, 'joint-copy');
  const [own, copy] = [read(dir, CAKE.id), read(dir, MOLE.id)];
  assert.equal(copy.fullText, JOINT);
  assert.ok(own.isCombinedReview && copy.isCombinedReview);
  assert.deepEqual([own.combinedWith, copy.combinedWith], [[MOLE.id], [CAKE.id]]);
  assert.equal(copy.assignedScore, undefined, 'scored on its own, never copied');
});

test('the sweep finds a recent article filed under one show only, and finds nothing the second time', (t) => {
  const dir = corpus(t, [jointRecord()]);
  const now = Date.parse('2026-12-28');
  const opts = { reviewTextsDir: dir, shows: SHOWS, nowMs: now, log: () => {} };
  assert.equal(sweepRecentJointArticles({ ...opts, dryRun: true }).filed.length, 1);
  assert.ok(!fs.existsSync(path.join(dir, MOLE.id)), 'a dry run writes nothing');
  assert.equal(sweepRecentJointArticles(opts).filed.length, 1);
  assert.equal(sweepRecentJointArticles(opts).filed.length, 0);
});

test('an article past the recent window is filed when its slice comes round, and a year of runs at one fixed hour meets every slice', (t) => {
  const dir = corpus(t, [jointRecord()]);
  const opts = { reviewTextsDir: dir, shows: SHOWS, nowMs: Date.parse('2028-12-28'), log: () => {} };
  const mine = sliceOf(CAKE.id);
  assert.equal(sweepRecentJointArticles(opts).filed.length, 0, 'the recent pass alone does not reach it');
  assert.equal(sweepRecentJointArticles({ ...opts, olderSlice: (mine + 1) % OLDER_SLICES }).checked, 0);
  assert.deepEqual(sweepRecentJointArticles({ ...opts, olderSlice: mine }).filed.map((f) => f.to), [MOLE.id]);
  assert.equal(sweepRecentJointArticles({ ...opts, olderSlice: mine }).filed.length, 0);
  const undated = corpus(t, [jointRecord({ publishDate: null })]);
  assert.equal(sweepRecentJointArticles({ ...opts, reviewTextsDir: undated, olderSlice: mine }).checked, 0, 'no date, no way to tell the run');
  const met = new Set(Array.from({ length: OLDER_SLICES }, (_, d) => sliceForRun(Date.parse('2027-01-02T04:30Z') + d * 86400000)));
  assert.equal(met.size, OLDER_SLICES);
});

test('a run that stopped half-way is finished by the next sweep', (t) => {
  const dir = corpus(t, [jointRecord()]);
  const opts = { reviewTextsDir: dir, shows: SHOWS, nowMs: Date.parse('2026-12-28'), log: () => {} };
  sweepRecentJointArticles(opts);
  const { isCombinedReview, combinedWith, ...unlinked } = read(dir, CAKE.id);
  fs.writeFileSync(path.join(dir, CAKE.id, 'mag--ann-critic.json'), JSON.stringify(unlinked));
  sweepRecentJointArticles(opts);
  assert.deepEqual(read(dir, CAKE.id).combinedWith, [MOLE.id]);
});

test('a copy ruled out for a show is neither named as joint nor refiled', (t) => {
  const dir = corpus(t, [jointRecord(), { ...jointRecord(), showId: MOLE.id, wrongShow: true }]);
  applyMultiShowFanoutToFile(path.join(dir, CAKE.id, 'mag--ann-critic.json'), { shows: SHOWS, reviewTextsDir: dir });
  assert.equal(read(dir, CAKE.id).combinedWith, undefined);
  assert.equal(read(dir, MOLE.id).wrongShow, true);
});

test('a hidden copy under one show does not stop the clean copy under another being shared', (t) => {
  const three = `https://mag.test/2026/12/cake-heist-the-polite-mole-lamplighters-wake-reviews`;
  const text = `${JOINT}\n\nLamplighter's Wake has Oona Rusk, Sid Farrow and Nell Abbott. Lamplighter's Wake ends the week.`;
  const dir = corpus(t, [jointRecord({ url: three, fullText: text, wrongShow: true }), { ...jointRecord({ url: three, fullText: text }), showId: MOLE.id }]);
  const r = sweepRecentJointArticles({ reviewTextsDir: dir, shows: SHOWS, nowMs: Date.parse('2026-12-28'), log: () => {} });
  assert.ok(r.filed.some((f) => f.from === MOLE.id && f.to === LAMP.id), JSON.stringify(r.filed));
});

const ROUNDUP = 'Three Shows at the Dockside Playhouse Bring Chaos to the Pier';
const PAGE = `${ROUNDUP}\n Cake Heist! ${fill('Pat Duarte', 3)} Cake Heist! ends well. The Polite Mole ${fill('Theo Brandt', 3)} The Polite Mole lingers. Lamplighter's Wake ${fill('Sid Farrow', 3)} See Lamplighter's Wake. Related: The Glass Orchard`;

test('a headline that only counts its shows is filed to each show the page reviews', async () => {
  const item = { headline: ROUNDUP, publishDate: '2026-12-20', url: 'https://paper.test/en/three-shows-at-the-dockside' };
  const ids = (x, t = PAGE) => countRoundupShows(x, t, SHOWS, { now: Date.parse('2026-12-21') }).map((s) => s.id).sort();
  assert.deepEqual(ids(item), [CAKE.id, MOLE.id, LAMP.id].sort(), 'a show only linked at the foot is left out');
  assert.deepEqual(ids({ ...item, headline: 'Dockside Playhouse Brings Chaos to the Pier' }), []);
  assert.deepEqual(ids({ ...item, publishDate: '2027-09-20' }), [], 'long closed');
  assert.deepEqual(ids(item, `Cake Heist! ${fill('Pat Duarte', 2)} Cake Heist!`), [], 'one show is not a round-up');

  const run = (outletCfg, headline = ROUNDUP, over = {}, ctx = {}) => decideFiling({ ...item, headline, ...over }, {
    outletId: 'paper', outletCfg, feedPool: SHOWS, liveShows: SHOWS, allShows: SHOWS, now: Date.parse('2026-12-21'), log: () => {}, readPage: async () => PAGE, confirm: async () => Object.assign([], {}), ...ctx,
  });
  const filed = await run({ countRoundups: true });
  assert.equal(filed.roundup, true);
  assert.equal(filed.matchedShows.length, 3);
  assert.equal((await run({ countRoundups: true }, ROUNDUP, { viaSerp: true, inFeed: true })).matchedShows.length, 3, 'search found it too');
  assert.equal((await run({ countRoundups: true }, ROUNDUP, { viaSerp: true })).matchedShows.length, 0, 'search alone proves nothing');
  assert.equal((await run({ countRoundups: true }, ROUNDUP, {}, { skipCandidate: (id) => id === LAMP.id })).matchedShows.length, 2, 'a show refused before stays refused');
  assert.equal((await run({})).matchedShows.length, 0, 'only on feeds of reviews');
  assert.equal((await run({ countRoundups: true }, 'Three Shows Announce Casting for Dockside Season')).matchedShows.length, 0, 'news');
});

test('the La Voce and OperaWire feeds read their review posts, not the paper\'s latest', () => {
  const { WP_API_CONFIG, OUTLET_STRATEGY_CONFIG } = require('../outlet-listing-poller.js');
  for (const id of ['la-voce-di-new-york', 'operawire']) {
    assert.match(WP_API_CONFIG[id].params, /(?:tags|categories)=\d+/);
    assert.equal(OUTLET_STRATEGY_CONFIG[id], undefined);
  }
});

test('a feed holding a single post is stale however fresh the post is', () => {
  const now = Date.parse('2027-01-01');
  const one = { newestAny: '2027-01-01', oldestAny: '2027-01-01', newestFiltered: '2027-01-01', latestReviewDate: '2026-12-19', now };
  assert.equal(isFeedStale({ ...one, filteredCount: 1, anyCount: 1 }), true);
  assert.equal(isFeedStale({ ...one, filteredCount: 10, anyCount: 10 }), false);
  assert.equal(isFeedStale({ ...one, filteredCount: 1, anyCount: 30 }), false, 'one match among thirty posts of the same day');
});

test('at New Year a yearly sitemap is read for both years', () => {
  const two = [{ url: 'a' }, { url: 'b' }];
  assert.equal(sitemapYearsDone(two, '2026-12-25', 2027), false, 'the window reaches into last year: read that file too');
  assert.equal(sitemapYearsDone(two, '2027-03-01', 2027), true);
  assert.equal(sitemapYearsDone([], '2027-03-01', 2027), false);
});
