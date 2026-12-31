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

// Third pass (2026-12-31): replaying every 2026 review from this outlet, not only the alarm's, showed six more the first
// pass would miss. Each case runs the real feed filter, filing decision and page check on a short stand-in page.
test('replay: hyphen taglines, "at <house>: <verdict>" and pages that name no credit on file are filed', async () => {
  const { decideFiling } = require('./lib/outlet-item-filing.js');
  const mk = (id, title, venue, previewsStartDate, openingDate, closingDate, names = {}) => ({ id, title, venue, previewsStartDate, openingDate, closingDate,
    category: 'off-west-end', market: 'west-end', status: 'open', ...names });
  const director = (name) => ({ creativeTeam: [{ name, role: 'Director' }] });
  const shows = [
    mk('choir', 'The Choir of Man', 'The Arts at Marble Arch', '2026-12-10', '2026-12-16', '2027-03-07', director('Nic Doodson')),
    mk('dickens', 'A Dickens of a Christmas', 'Park Theatre', '2026-12-15', '2026-12-18', '2027-01-09', { cast: [{ name: 'Ellie Jay Cooper' }] }),
    mk('ceilidh', 'Ceilidh The Musical', 'Shoreditch Town Hall', '2026-10-22', '2026-10-29', '2027-02-28', { cast: [{ name: 'Kirsty Findlay' }] }),
    mk('larson', 'The Jonathan Larson Project', 'Southwark Playhouse', '2026-07-09', '2026-07-13', '2026-08-22', director('John Simpkins')),
    mk('pianist', 'The Pianist', 'Park Theatre', '2026-10-15', '2026-10-22', '2026-11-28'),
    mk('memoriam', 'Memoriam', 'Southwark Playhouse', '2026-10-22', '2026-10-26', '2026-11-21', director('Daniel Goldman')),
    mk('panto', 'Cinderella', 'Charing Cross Theatre', '2026-12-10', '2026-12-16', '2027-01-09', director('Ann Example')),
    mk('oldpanto', 'Cinderella', 'Gillian Lynne Theatre', '2021-07-01', '2021-08-18', '2022-06-12', { status: 'closed' }),
    mk('oldchoir', 'The Choir of Man', 'Arts Theatre', '2022-10-13', '2022-10-13', '2024-12-31', { status: 'closed' }),
    mk('cratchits', 'Meet the Cratchits', 'Park Theatre', '2026-12-10', '2026-12-16', '2027-01-09'),
    mk('oneday', 'One Day', 'Park Theatre', '2026-10-01', undefined, '2026-12-30'),
    mk('yippee', 'Yippee Ki Yay', 'Riverside Studios', '2026-12-08', '2026-12-08', '2026-12-19', { cast: [{ name: 'Darrell Bailey' }] }),
  ];
  // The pool is what ran on the item's date, as in the live poller.
  const file = async (headline, publishDate, page = '') => {
    const item = { headline, publishDate, url: `https://www.londonbornandbred.co.uk/post/${headline.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`, description: '', author: '' };
    if (!poller.applyRssFilters([item], cfg).length) return [];
    const pool = shows.filter((s) => s.previewsStartDate <= publishDate && Date.parse(s.closingDate) >= Date.parse(publishDate) - 7 * 86400000);
    const stats = { fetched: 0, confirmed: 0, unconfirmed: 0, overBudget: 0, failed: 0 };
    const { matchedShows } = await decideFiling(item, {
      outletId: 'londonbornandbred', outletCfg: cfg, feedPool: pool, activeShows: pool, liveShows: pool, allShows: shows, now: Date.parse(publishDate), log: () => {},
      confirm: (u, cands, o) => poller.confirmOnPage(u, cands, stats, { ...o, fetcher: async () => `<h1>${headline}</h1><p>${page}</p><p>Related Posts See All Night City at Southwark Playhouse The Pianist at Park Theatre Memoriam</p>` }),
    });
    return matchedShows.map((s) => s.id);
  };
  assert.deepEqual(await file('The Choir of Man - Arts Theatre Marble Arch', '2026-12-23', 'The Arts At Marble Arch, London, W1H 7DX'), ['choir']);
  assert.deepEqual(await file('A Dickens of a Christmas at Park Theatre: A Little Too Much Dickens?', '2026-12-26', 'Ellie Jay Cooper is singing carols.'), ['dickens']);
  assert.deepEqual(await file('CEILIDH - a new musical', '2026-10-30', 'Kirsty Findlay leads the dance.'), ['ceilidh']);
  assert.deepEqual(await file('The Jonathan Larson Project - Southwark Playhouse Borough', '2026-07-18', 'Directed by John Simpkins.'), ['larson']);
  assert.deepEqual(await file('The Pianist – Park Theatre, Finsbury Park', '2026-10-25', 'Park Theatre, Clifton Terrace, Finsbury Park N43JP'), ['pianist']);
  assert.deepEqual(await file('Memoriam', '2026-10-28', 'Venue: Southwark Playhouse Borough, 77-85 Newington Causeway, London SE1 6BD'), ['memoriam']);
  assert.deepEqual(await file('Memoriam', '2026-10-28', 'The story centres on Rachel.'), [], 'a house named only in the related-posts rail proves nothing');
  const park = 'Venue: Park Theatre, Clifton Terrace, London N4 3JP';
  for (const h of ['The Pianist at Park Theatre - A Treat', 'The Pianist at Park Theatre: A Treat: 5 stars']) assert.deepEqual(await file(h, '2026-10-25', park), ['pianist'], h);
  assert.deepEqual(await file('Meet the Cratchits', '2026-12-18', park), ['cratchits'], 'feature words inside the title');
  assert.deepEqual(await file('One Day', '2026-11-10', park), ['oneday'], 'no opening date on file, still running');
  for (const h of ['Memoriam - a preview', 'Memoriam: in rehearsal', 'Memoriam – coming to London this autumn']) {
    assert.deepEqual(await file(h, '2026-10-24', 'Southwark Playhouse, 77-85 Newington Causeway, London SE1 6BD'), [], h);
  }
  for (const h of ['The Pianist: Tender, Haunting', 'The Pianist: Coming to terms with loss', 'The Pianist: Pure Theatre']) assert.deepEqual(await file(h, '2026-10-25', park), ['pianist'], h);
  for (const h of ['Yippee Ki Yay - The Lowry', 'Yippee Ki Yay – The Lowry, Salford', 'Yippee Ki Yay - Theatre Royal, Newcastle upon Tyne', 'Yippee Ki Yay - Hackney Empire', 'YIPPEE KI YAY - HACKNEY EMPIRE', 'Yippee Ki Yay - at the Lowry, Salford', 'Yippee Ki Yay - Q&A with the director']) {
    assert.deepEqual(await file(h, '2026-12-18', 'Darrell Bailey stars.'), [], h);
  }
  const { titleOnlyHookFor } = require('./lib/outlet-listing-helpers');
  const housed = (venue, article, pageDate = '2026-12-08') => titleOnlyHookFor(cfg)({ title: 'X', venue, previewsStartDate: '2026-12-01', openingDate: '2026-12-05' }, { pageDate, pageText: `${article} Related Posts` });
  for (const [venue, article, want] of [
    ['Park Theatre', 'Until 28 November Park Theatre, Clifton Terrace, London N4 3JP', true],
    ['Noël Coward Theatre', 'Venue: Noël Coward Theatre, 85-88 St Martins Lane, London WC2N 4AP', true],
    ["Sadler's Wells", 'Sadler’s Wells, Rosebery Avenue, London EC1R 4TN', true],
    ["Sadler's Wells", "Venue: Sadler's Wells East, 101 Carpenters Road, London E20 2AR", false],
    ['The Arts at Marble Arch powered by TodayTix', 'Venue: The Arts At Marble Arch, London, W1H 7DX', true],
    ["Duke of York's Theatre", "Duke of York's Theatre, St. Martin's Lane, London WC2N 4BG", true],
    ['Park Theatre', 'Transferred from Park Theatre, Hackney Empire, 291 Mare Street, London E8 1EJ', false],
    ['Palace Theatre', 'Palace Theatre, Oxford Street, Manchester M1 6FT', false],
    ['Soho Theatre', 'Venue: Soho Theatre Walthamstow, 186 Hoe Street, London E17 4QH', false],
    ['Park Theatre', 'After its run at Park Theatre the show now plays the Lowry, Pier 8, Salford M50 3AZ', false],
  ]) assert.equal(housed(venue, article), want, article);
  assert.equal(housed('Park Theatre', park, '2026-12-01'), true, 'first preview');
  assert.equal(housed('Park Theatre', park, '2026-11-29'), false, 'a booking notice before the first preview');
  assert.deepEqual(await file('Cinderella', '2026-12-18', 'Venue: Troubadour Charing Cross Theatre, London WC2N 6NL'), [], 'a longer house name');
  assert.deepEqual(await file('Cinderella', '2026-12-18', 'Her last hit was at Charing Cross Theatre. Fairfield Halls, Croydon CR9 1DG'), [], 'a passing mention');
  // Stays out: a Salford stop reviewed 15 days after the London opening, news, features, and another house.
  assert.deepEqual(await file('Yippee Ki Yay', '2026-12-18', '23rd December at the Lowry in Salford.'), [], 'inside the window too');
  assert.deepEqual(await file('Yippee Ki Yay - The Lowry, Salford', '2026-12-18', 'Darrell Bailey stars at the Lowry in Salford.'), []);
  assert.deepEqual(await file('The Choir of Man - What to expect', '2026-12-18', 'The Arts At Marble Arch'), []);
  assert.deepEqual(await file('The Choir of Man: meet the cast', '2026-12-18', 'The Arts At Marble Arch'), []);
  assert.deepEqual(await file('Cinderella - a walk in the park', '2026-12-18', 'Fairfield Halls, Croydon.'), []);
  assert.deepEqual(await file('Yippee Ki Yay', '2026-12-23', '23rd December at the Lowry in Salford.'), []);
  assert.deepEqual(await file('The Choir of Man - extends its run', '2026-12-23'), []);
  assert.deepEqual(await file('A Dickens of a Christmas at Park Theatre: What to expect', '2026-12-26', 'Ellie Jay Cooper stars.'), []);
  assert.deepEqual(await file('A Dickens of a Christmas at Hackney Empire: A Treat', '2026-12-26', 'Ellie Jay Cooper stars.'), []);
  const { itemReadsAsReview } = require('./lib/outlet-listing-helpers');
  const bennet = (tail) => itemReadsAsReview({ url: 'https://x/post/y', headline: `Miss Bennet: Christmas at Pemberley at Park Theatre: ${tail}` },
    mk('bennet', 'Miss Bennet: Christmas at Pemberley', 'Park Theatre', '2026-12-10', '2026-12-16', '2027-01-09'), { titleAtHouse: true });
  assert.equal(bennet('A Festive Treat'), true, 'a title with its own colon stays whole');
  assert.deepEqual(await file('Cinderella', '2026-12-18', 'A fine panto in Croydon.'), [], 'a title several productions share needs a credit or its house');
  assert.deepEqual(await file('Cinderella', '2026-12-18', 'Directed by Ann Example.'), ['panto']);
});
