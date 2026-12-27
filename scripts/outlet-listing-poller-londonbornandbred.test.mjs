/**
 * BRO-9215: londonbornandbred had no listing strategy, so the first pass relied on SERP and missed
 * Fly You Fools, Dick Whittington And His Cat and Stick Man (all found days later by audit-aggregator-gap).
 * The fixture is a live copy of https://www.londonbornandbred.co.uk/blog-feed.xml (2026-12-22).
 * Second pass (2026-12-22): the first fix filtered on the word "review", so Sherlock's Last Tape (headline = bare
 * title, slug /sherlock-s-last-tape) was still missed on 2026-12-16, as were Cinderella: Buttons Undone! and
 * "JACK AND THE BEANSTALK AT THE HACKNEY EMPIRE". The filter now drops only non-review posts.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
// decideFiling's venue rules read data/shows.json: a fixed empty fixture keeps this test off live data (live-data-lane).
const { useShowsFixture } = require('./lib/shows-json-fixture.js');
process.on('exit', useShowsFixture([]));
const poller = require('./outlet-listing-poller.js');
const { parseRssFeed } = require('./lib/outlet-listing-helpers');

const cfg = poller.OUTLET_STRATEGY_CONFIG.londonbornandbred;

test('londonbornandbred has an rss listing strategy on its blog feed', () => {
  assert.ok(cfg, 'londonbornandbred missing from OUTLET_STRATEGY_CONFIG');
  assert.equal(cfg.strategy, 'rss');
  assert.match(cfg.url, /londonbornandbred\.co\.uk\/blog-feed\.xml/);
  assert.equal(poller.SKIP_OUTLETS.has('londonbornandbred'), false);
});

test('feed fixture keeps every missed Off-West End review, labelled or not', () => {
  assert.ok(cfg, 'londonbornandbred missing from OUTLET_STRATEGY_CONFIG');
  const xml = fs.readFileSync(new URL('./fixtures/londonbornandbred-feed.xml', import.meta.url), 'utf8');
  const items = parseRssFeed(xml, new Date('2026-01-01'));
  const kept = poller.applyRssFilters(items, cfg).map((i) => i.url);
  assert.ok(!kept.some((u) => /jack-off-the-beanstalk|adult-pantomime-2026|christmas-shows-2026/.test(u)), 'cancelled-interview and dated listicle posts must be dropped');
  for (const slug of ['review-of-fly-you-fools-at-southwark-playhouse', 'review-of-dick-whittington-and-his-cat-adults-only', 'stick-man-the-review',
    '/sherlock-s-last-tape', '/cinderella-buttons-undone', '/jack-and-the-beanstalk-at-the-hackney-empire']) {
    assert.ok(kept.some((u) => u.includes(slug)), slug);
  }
});

test('non-review headline filter: listicles, interviews and notices out, bare-title reviews in', () => {
  const re = poller.LBB_NOT_REVIEW_HEADLINE;
  for (const h of ['Christmas Shows 2026: London’s best festive theatre', "Adult Pantomime 2026: London's Naughtiest Festive Theatre Shows",
    'Jack OFF the Beanstalk: London’s ‘Filthiest Pantomime’ UPDATE - NOW CANCELLED', 'Interview: Simon Gross']) assert.equal(re.test(h), false, h);
  for (const h of ["Sherlock's Last Tape", 'Cinderella: Buttons Undone!', 'JACK AND THE BEANSTALK AT THE HACKNEY EMPIRE', 'Review of Potted Panto',
    'Review of The Interview', 'Stick Man - The Review']) assert.equal(re.test(h), true, h);
  assert.equal(re.test('What’s On in London this Christmas'), false, 'curly apostrophe');
  // A show-titled interview with no exclusion word passes the filter; pageConfirmUnlabelled stops it reaching a
  // different same-titled production (next tests); content verification (isNonReview) excludes it as a non-review.
  assert.equal(re.test('Jack OFF the Beanstalk: London’s ‘Filthiest Pantomime’'), true);
});

test('unlabelled matches are page-confirmed and the title-at-house rule is opt-in for this outlet only', () => {
  assert.equal(cfg.pageConfirmUnlabelled, true, 'no review word required, so a wordless match must be confirmed on the article page');
  assert.ok(!cfg.pageConfirmAll, 'the page check refuses labelled reviews (Miss Bennet, Potted Panto)');
  assert.equal(cfg.titleAtHouseReviews, true);
  const others = Object.entries(poller.OUTLET_STRATEGY_CONFIG).filter(([id, c]) => id !== 'londonbornandbred' && c && c.titleAtHouseReviews);
  assert.deepEqual(others.map(([id]) => id), []);
});

test('bare-title and "<Title> at <own house>" headlines read as reviews; another house or extra words do not', () => {
  const { itemReadsAsReview } = require('./lib/outlet-listing-helpers');
  const base = 'https://www.londonbornandbred.co.uk/post/';
  const sherlock = { id: 'sherlocks-last-tape-off-west-end-2026', title: "Sherlock's Last Tape", venue: 'Southwark Playhouse', category: 'off-west-end' };
  assert.equal(itemReadsAsReview({ url: base + 'sherlock-s-last-tape', headline: "Sherlock's Last Tape", description: '' }, sherlock), true);
  const jack = { id: 'jack-and-the-beanstalk-off-west-end-2026', title: 'Jack and The Beanstalk', venue: 'Hackney Empire', category: 'off-west-end' };
  const read = (headline) => itemReadsAsReview({ url: base + 'x', headline, description: '' }, jack, { titleAtHouse: true });
  assert.equal(itemReadsAsReview({ url: base + 'x', headline: 'Jack and the Beanstalk at Hackney Empire', description: '' }, jack), false, 'off unless the outlet opts in');
  assert.equal(read('JACK AND THE BEANSTALK AT THE HACKNEY EMPIRE'), true);
  assert.equal(read('Jack and the Beanstalk at Hackney Empire'), true);
  assert.equal(read('Jack and the Beanstalk at Hackney Empire extends run'), false);
  assert.equal(read('Jack and the Beanstalk at the Emerald Theatre'), false);
  const padd = { id: 'paddington-the-musical-west-end-2025', title: 'Paddington The Musical', venue: 'Savoy Theatre', category: 'west-end' };
  assert.equal(itemReadsAsReview({ url: base + 'x', headline: 'PADDINGTON THE MUSICAL AT THE SAVOY THEATRE', description: '' }, padd, { titleAtHouse: true }), true, 'full title with "The Musical"');
  const kh = { id: 'god-is-a-woman-the-musical-off-west-end-2026', title: 'God Is A Woman The Musical', venue: "King's Head Theatre", category: 'off-west-end' };
  assert.equal(itemReadsAsReview({ url: base + 'x', headline: 'God Is A Woman The Musical at the King’s Head Theatre', description: '' }, kh, { titleAtHouse: true }), true, 'curly apostrophe in house');
});

test('feed is title-led so promo, listicle and non-review posts are not filed as reviews', () => {
  assert.equal(cfg.titleLedReviews, true);
  const { itemReadsAsReview } = require('./lib/outlet-listing-helpers');
  const show = { id: 'x', title: 'Cinderella' };
  const base = 'https://www.londonbornandbred.co.uk/post/';
  const read = (slug, headline) => itemReadsAsReview({ url: base + slug, headline, description: '' }, show);
  assert.equal(read('christmas-shows-2026-london-s-best-festive-theatre-pantomimes-musicals', 'Christmas Shows 2026: best festive theatre'), false);
  assert.equal(read('sophie-s-surprise-christmas-party', "Sophie's Surprise Christmas Party"), false);
  assert.equal(read('review-of-fly-you-fools-at-southwark-playhouse', 'Review of Fly You Fools at Southwark Playhouse'), true);
});

test('decideFiling: a wordless item files only after the page check; a "Review of" item files without one', async () => {
  const { decideFiling } = require('./lib/outlet-item-filing.js');
  const mk = (id, title, venue) => ({ id, title, venue, category: 'off-west-end', market: 'off-west-end', openingDate: '2026-12-10', previewsStartDate: '2026-12-10', status: 'open' });
  const sherlock = mk('sherlocks-last-tape-off-west-end-2026', "Sherlock's Last Tape", 'Southwark Playhouse');
  const jack = mk('jack-and-the-beanstalk-off-west-end-2026', 'Jack and The Beanstalk', 'Hackney Empire');
  const bennet = mk('miss-bennet-christmas-at-pemberley-off-west-end-2026', 'Miss Bennet: Christmas at Pemberley', 'Park Theatre');
  const shows = [sherlock, jack, bennet];
  const run = async (item, pageOk) => {
    const asked = [];
    const { matchedShows } = await decideFiling({ publishDate: '2026-12-16', description: '', author: 'Sarah', ...item }, {
      outletId: 'londonbornandbred', outletCfg: cfg, feedPool: shows, allShows: shows, liveShows: shows, log: () => {},
      confirm: async (u, cands) => { asked.push(cands.map((c) => c.show.id)); return pageOk ? cands.map((c) => c.show) : []; },
    });
    return { ids: matchedShows.map((s) => s.id), asked: asked.length };
  };
  const base = 'https://www.londonbornandbred.co.uk/post/';
  assert.deepEqual(await run({ headline: "Sherlock's Last Tape", url: base + 'sherlock-s-last-tape' }, true), { ids: [sherlock.id], asked: 1 });
  assert.deepEqual((await run({ headline: "Sherlock's Last Tape", url: base + 'sherlock-s-last-tape' }, false)).ids, [], 'page check refused: not filed');
  assert.deepEqual(await run({ headline: 'JACK AND THE BEANSTALK AT THE HACKNEY EMPIRE', url: base + 'jack-and-the-beanstalk-at-the-hackney-empire' }, true), { ids: [jack.id], asked: 1 });
  assert.deepEqual(await run({ headline: 'Review of Miss Bennet: Christmas at Pemberley', url: base + 'review-of-miss-bennet-christmas-at-pemberley' }, false), { ids: [bennet.id], asked: 0 });
});
