import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const lib = require('./we-major-recovery.js');

const show = (o = {}) => ({
  id: 's1', title: 'Hamlet', season: '2018-2019', discoverySource: 'we-historical:wos',
  venue: 'Old Vic Theatre', openingDate: '2018-10-10', closingDate: '2018-12-20', ...o,
});
const rev = (showId, outletId, score = 70) => ({ showId, outletId, assignedScore: score });

test('buildSlots: counts only scored reviews, maps mail-on-sunday to daily-mail', () => {
  const rows = lib.buildSlots(
    [show()],
    [rev('s1', 'guardian'), rev('s1', 'mail-on-sunday'), rev('s1', 'times-uk', null), rev('s1', 'express-uk')],
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].counted, 3);
  assert.equal(rows[0].majorHeld, 2);
  assert.ok(!rows[0].missing.includes('guardian'));
  assert.ok(!rows[0].missing.includes('daily-mail'));
  assert.ok(rows[0].missing.includes('times'));
});

test('buildSlots: skips non-historical shows and seasons outside the range', () => {
  const rows = lib.buildSlots(
    [show(), show({ id: 'b', discoverySource: 'broadway' }), show({ id: 'c', season: '2022-2023' })], [],
  );
  assert.deepEqual(rows.map(r => r.id), ['s1']);
});

test('orderQueue: tier 1 first, then fewest counted reviews', () => {
  const rows = [
    { id: 'a', title: 'A', season: '2018-2019', counted: 9, missing: ['artsdesk', 'guardian'] },
    { id: 'b', title: 'B', season: '2018-2019', counted: 2, missing: ['guardian', 'stage'] },
  ];
  const q = lib.orderQueue(rows);
  assert.deepEqual(q.map(x => `${x.showId}:${x.slot}`), ['b:guardian', 'a:guardian', 'b:stage', 'a:artsdesk']);
  assert.deepEqual(lib.orderQueue(rows, { slots: new Set(['stage']) }).map(x => x.slot), ['stage']);
});

test('showWindow: UK trusted outlets get the longer pre-preview lead, open runs are capped', () => {
  const trusted = lib.showWindow(show(), 'guardian');
  const other = lib.showWindow(show(), 'artsdesk');
  assert.ok(trusted.start < other.start);
  assert.equal(trusted.end > '2018-12-20', true);
  const open = lib.showWindow(show({ closingDate: undefined }), 'guardian');
  assert.equal(open.end, lib.addDays('2018-10-10', 365));
  assert.equal(lib.showWindow({ id: 'x' }, 'guardian'), null);
});

test('matchWosPosts: title, date window and exact venue must agree', () => {
  const rows = [{ id: 's1', missing: ['whatsonstage'] }];
  const shows = [show()];
  const ok = { url: 'u1', date: '2018-10-11', title: 'Hamlet', venue: 'Old Vic Theatre' };
  assert.equal(lib.matchWosPosts(rows, shows, [ok]).length, 1);
  // substring venue (Bristol Old Vic) is another production
  assert.equal(lib.matchWosPosts(rows, shows, [{ ...ok, venue: 'Bristol Old Vic' }]).length, 0);
  assert.equal(lib.matchWosPosts(rows, shows, [{ ...ok, date: '2019-06-01' }]).length, 0);
  assert.equal(lib.matchWosPosts(rows, shows, [{ ...ok, title: 'Macbeth' }]).length, 0);
  // no venue: accepted only as the single hit
  const noVenue = { ...ok, venue: '' };
  assert.equal(lib.matchWosPosts(rows, shows, [noVenue]).length, 1);
  assert.equal(lib.matchWosPosts(rows, shows, [noVenue, { ...noVenue, url: 'u2' }]).length, 0);
  assert.equal(lib.matchWosPosts([{ id: 's1', missing: ['guardian'] }], shows, [ok]).length, 0);
});

test('ledgerUsd: scrapingdog at PAYG rate, bright data per request, unknown providers free', () => {
  const pricing = {
    scrapingdog: { usdPerUnit: 0.00009, paygUsdPerUnit: 0.0004 },
    scrapingbee: { usdPerUnit: 0.0001 },
    brightdata: { usdPerUnit: 0.0015 },
  };
  const { usd, byProvider } = lib.ledgerUsd([
    { provider: 'scrapingdog', credits: 5 },
    { provider: 'scrapingbee', credits: 10 },
    { provider: 'brightdata', fn: 'web-unlocker' },
    { provider: 'brightdata', fn: 'web-unlocker', success: false },
    { provider: 'brightdata', fn: 'something-else' },
    { provider: 'browserbase', credits: 99 },
  ], pricing);
  assert.ok(Math.abs(usd - (0.002 + 0.001 + 0.0015)) < 1e-9);
  assert.ok(byProvider.scrapingdog > 0);
});

test('CostTally: projects scoring, reserves, and stops before the cap', () => {
  const t = new lib.CostTally({ capUsd: 1, scoringUsdPerReview: 0.1, reserveUsd: 0.2 });
  t.setScraperUsd(0.3);
  t.recordWritten(3);
  assert.ok(Math.abs(t.projectedTotalUsd - 0.8) < 1e-9);
  assert.equal(t.wouldExceed(0.05), false);
  assert.equal(t.wouldExceed(0.2), true);
  assert.match(t.line(), /^COST TALLY scraper=\$0\.300 .*cap=\$1$/);
});

test('SERP domains are bare hosts the scraper host matcher accepts; observer is never searched', () => {
  const { domainMatchesExpected } = require('../lib/scraper.js');
  for (const m of lib.MAJOR) {
    if (m.serp === false) continue;
    assert.equal(domainMatchesExpected(m.domain, m.domain), true, m.slot);
    assert.ok(!m.domain.includes('/'), `${m.slot} domain must be a bare host`);
  }
  assert.equal(lib.BY_SLOT.get('observer').serp, false);
});

test('CostTally: prior campaign spend and files count against the cap', () => {
  const t = new lib.CostTally({ capUsd: 10, scoringUsdPerReview: 0.1, priorScraperUsd: 6, priorWritten: 20 });
  t.setScraperUsd(1);
  assert.ok(Math.abs(t.projectedTotalUsd - 9) < 1e-9);
  assert.equal(t.wouldExceed(0.95), true);
});

test('ledgerUsd: sinceIso ignores earlier rows', () => {
  const pricing = { scrapingdog: { usdPerUnit: 0.1 }, scrapingbee: { usdPerUnit: 0 }, brightdata: { usdPerUnit: 0 } };
  const rows = [{ provider: 'scrapingdog', credits: 1, ts: '2026-01-01T00:00:00Z' }, { provider: 'scrapingdog', credits: 1, ts: '2026-02-01T00:00:00Z' }];
  assert.ok(Math.abs(lib.ledgerUsd(rows, pricing, '2026-01-15T00:00:00Z').usd - 0.1) < 1e-9);
});

test('hostMatchesSlot: Times reviews live on thetimes.co.uk and thetimes.com, subdomains count, lookalikes do not', () => {
  const m = lib.BY_SLOT.get('times');
  assert.equal(lib.hostMatchesSlot(m, 'www.thetimes.co.uk'), true);
  assert.equal(lib.hostMatchesSlot(m, 'thetimes.com'), true);
  assert.equal(lib.hostMatchesSlot(m, 'notthetimes.co.uk'), false);
  assert.equal(lib.hostMatchesSlot(lib.BY_SLOT.get('guardian'), 'www.theguardian.com'), true);
});

test('norm folds diacritics so accented titles match', () => {
  assert.equal(lib.norm('Café Müller'), lib.norm('Cafe Muller'));
});

test('matchGuardianResults: tone/reviews, Guardian only, title in headline, window, venue in text, unambiguous', () => {
  const s = show({ title: 'The Lehman Trilogy', openingDate: '2018-07-12', venue: 'Piccadilly Theatre' });
  const r = (date, headline, o = {}) => ({ webUrl: `https://www.theguardian.com/stage/${date}/${headline.length}`, webTitle: headline,
    webPublicationDate: `${date}T20:00:00Z`, fields: { headline, publication: 'The Guardian', bodyText: 'At the Piccadilly Theatre, London' }, tags: [{ id: 'tone/reviews' }], ...o });
  const only = x => lib.matchGuardianResults(s, x).map(h => h.date);
  assert.deepEqual(only([r('2018-07-13', 'The Lehman Trilogy review – epic')]), ['2018-07-13']);
  assert.deepEqual(only([r('2018-07-13', 'The Lehman Trilogy review', { fields: { headline: 'The Lehman Trilogy review', publication: 'theguardian.com', bodyText: 'Piccadilly Theatre' } })]), ['2018-07-13']);
  assert.deepEqual(only([r('2019-07-13', 'The Lehman Trilogy review – revival')]), []); // outside window
  assert.deepEqual(only([r('2018-07-13', 'The Lehman Trilogy: a feature', { tags: [{ id: 'tone/features' }] })]), []);
  assert.deepEqual(only([r('2018-07-13', 'The Lehman Trilogy review', { fields: { headline: 'The Lehman Trilogy review', publication: 'The Observer', bodyText: 'Piccadilly Theatre' } })]), []); // Observer
  assert.deepEqual(only([r('2018-07-13', 'The Lehman Trilogy review', { fields: { headline: 'The Lehman Trilogy review', publication: 'The Guardian', bodyText: 'At the Park Avenue Armory, New York' } })]), []); // other production
  assert.deepEqual(only([r('2018-07-13', 'Hamlet review')]), []); // other show
  assert.deepEqual(only([r('2018-07-13', 'The Lehman Trilogy review – a'), r('2018-07-20', 'The Lehman Trilogy review – b')]), []); // ambiguous
  assert.deepEqual(lib.matchGuardianResults(show({ openingDate: null }), []), []);
});

test('matchGuardianResults: pre-2013 guardian.co.uk label and former venue names (BRO-6503)', () => {
  const r = (headline, publication, standfirst, bodyText = 'Until 8 October.') => ({ webUrl: 'https://www.theguardian.com/stage/2011/oct/01/x', webTitle: headline,
    webPublicationDate: '2011-10-01T20:00:00Z', fields: { headline, publication, standfirst, bodyText }, tags: [{ id: 'tone/reviews' }] });
  const dorfman = show({ title: 'Collaborators', openingDate: '2011-09-20', venue: 'Dorfman Theatre' });
  assert.equal(lib.matchGuardianResults(dorfman, [r('Collaborators – review', 'guardian.co.uk', 'Cottesloe, London')]).length, 1);
  assert.equal(lib.matchGuardianResults(dorfman, [r('Collaborators – review', 'The Observer', 'Cottesloe, London')]).length, 0);
  assert.equal(lib.matchGuardianResults(dorfman, [r('Collaborators – review', 'guardian.co.uk', 'Crucible, Sheffield')]).length, 0);
  const haymarket = show({ title: 'Flare Path', openingDate: '2011-09-24', venue: 'Theatre Royal Haymarket' });
  assert.equal(lib.matchGuardianResults(haymarket, [r('Flare Path – review', 'The Guardian', 'Haymarket, London')]).length, 1);
});

test('venueAgrees: former names and Theatre Royal short forms', () => {
  assert.equal(lib.venueAgrees('Harold Pinter Theatre', 'Comedy Theatre'), true);
  assert.equal(lib.venueAgrees('Theatre Royal Drury Lane', 'Drury Lane'), true);
  assert.equal(lib.venueAgrees('Dorfman Theatre', 'Lyttelton Theatre'), false);
  assert.equal(lib.venueAgrees('', 'Comedy Theatre'), false);
});

test('venueAgrees: Royal Court keeps its name (no bare "court")', () => {
  assert.equal(lib.venueAgrees('Royal Court', 'Court'), false);
  assert.equal(lib.venueAgrees('Royal Court Theatre', 'Royal Court'), true);
});

test('former and short venue names count only as a place, not as a word (BRO-6503 review)', () => {
  const r = (headline, standfirst, bodyText) => ({ webUrl: 'u', webTitle: headline, webPublicationDate: '2011-10-01T20:00:00Z',
    fields: { headline, publication: 'guardian.co.uk', standfirst, bodyText }, tags: [{ id: 'tone/reviews' }] });
  const pinter = show({ title: 'Jumpy', openingDate: '2011-09-20', venue: 'Harold Pinter Theatre' });
  assert.equal(lib.matchGuardianResults(pinter, [r('Jumpy – review', 'Bristol Old Vic', 'A black comedy.')]).length, 0);
  assert.equal(lib.matchGuardianResults(pinter, [r('Jumpy – review', '', 'Comedy, London. Until 8 October.')]).length, 1);
  const hay = show({ title: 'Flare Path', openingDate: '2011-09-24', venue: 'Theatre Royal Haymarket' });
  assert.equal(lib.matchGuardianResults(hay, [r('Flare Path – review', 'Leicester Haymarket', 'Fine.')]).length, 0);
  assert.equal(lib.venueAgrees('Dorfman Theatre (National Theatre)', 'Cottesloe'), true);
  assert.equal(lib.venueAgrees('Haymarket, Theatre Royal', 'Haymarket'), true);
});

test('Guardian news and blog pieces tagged tone/reviews are not reviews (BRO-6503)', () => {
  const r = (url, headline, f = {}) => ({ webUrl: `https://www.theguardian.com/stage/${url}`, webTitle: headline, webPublicationDate: '2011-04-19T20:00:00Z',
    fields: { headline, publication: 'guardian.co.uk', bodyText: 'at the Wyndham\'s Theatre, London', ...f }, tags: [{ id: 'tone/reviews' }] });
  const s = show({ title: 'Clybourne Park', openingDate: '2011-04-10', venue: "Wyndham's Theatre" });
  assert.equal(lib.matchGuardianResults(s, [r('2011/apr/19/clybourne-park-wins-drama-pulitzer', 'West End hit Clybourne Park wins Pulitzer prize for drama')]).length, 0);
  assert.equal(lib.matchGuardianResults(s, [r('theatreblog/2011/apr/19/x', 'Clybourne Park review: why it works')]).length, 0);
  assert.equal(lib.matchGuardianResults(s, [r('2011/apr/19/clybourne-park-billington', 'Clybourne Park', { starRating: 4 })]).length, 1);
  assert.equal(lib.matchGuardianResults(s, [r('2011/apr/19/clybourne-park-review', 'Clybourne Park – review')]).length, 1);
  assert.equal(lib.matchGuardianResults(s, [r('2011/apr/19/x', 'Clybourne Park', { starRating: '4' })]).length, 1);
  assert.equal(lib.matchGuardianResults(s, [r('2011/apr/19/x', 'Clybourne Park', { starRating: ' ' })]).length, 0);
  assert.equal(lib.matchGuardianResults(s, [r('2011/apr/19/x', 'Clybourne Park and more: review roundup')]).length, 0);
});

test('guardianItemIsReview is the shared Guardian review predicate (BRO-6503, outlet-census)', () => {
  const { guardianItemIsReview } = require('./we-major-recovery.js');
  assert.equal(guardianItemIsReview({ webUrl: 'https://www.theguardian.com/stage/theatreblog/2011/x', fields: { headline: 'Why theatre review culture matters' } }), false);
  assert.equal(guardianItemIsReview({ webUrl: 'https://www.theguardian.com/stage/2011/apr/19/clybourne-park-pulitzer', fields: { headline: 'Clybourne Park wins Pulitzer prize' } }), false);
  assert.equal(guardianItemIsReview({ webUrl: 'https://www.theguardian.com/stage/2011/feb/04/x', fields: { headline: 'Clybourne Park', starRating: '4' } }), true);
  assert.equal(guardianItemIsReview({ webUrl: 'https://www.theguardian.com/stage/2011/feb/04/y', fields: { headline: 'Clybourne Park – review' } }), true);
});

test('urlSlugNamesTitle: Stage slugs name the show even when the body does not', () => {
  const u = (slug) => `https://www.thestage.co.uk/reviews/${slug}`;
  assert.equal(lib.urlSlugNamesTitle(u('the-father-at-wyndhams-theatre-london--carefully-calibrated-but-too-clinical'), 'The Father', "Wyndham's Theatre"), true);
  assert.equal(lib.urlSlugNamesTitle(u('irving-berlins-white-christmas'), 'White Christmas', 'Dominion Theatre'), true);
  assert.equal(lib.urlSlugNamesTitle(u('the-mentalists'), 'The Mentalists', 'Wyndhams Theatre'), true);
  assert.equal(lib.urlSlugNamesTitle(u('taken-at-midnight'), 'Taken at Midnight', 'Theatre Royal Haymarket'), true);
  assert.equal(lib.urlSlugNamesTitle(u('taken-at-midnight-review-at-theatre-royal-haymarket-london--gripping'), 'Taken at Midnight', 'Theatre Royal Haymarket'), true);
  assert.equal(lib.urlSlugNamesTitle(u('mr-footes-other-leg-review-at-theatre-royal-haymarket-london--witty-and-warm-hearted'), "Mr Foote's Other Leg", 'Theatre Royal Haymarket'), true);
  assert.equal(lib.urlSlugNamesTitle(u('damon-albarns-wonderland-review-at-the-olivier-national-theatre--disappointing'), 'Wonder.land', 'Olivier Theatre'), true);
});

test('urlSlugNamesTitle: other shows, other venues, roundups and long slugs do not match', () => {
  const u = (slug) => `https://www.thestage.co.uk/reviews/${slug}`;
  assert.equal(lib.urlSlugNamesTitle(u('the-mother-at-the-national-theatre'), 'The Father', 'Wyndhams Theatre'), false);
  assert.equal(lib.urlSlugNamesTitle(u('hangmen-review-at-wyndhams'), 'Hang', 'Duchess Theatre'), false);
  assert.equal(lib.urlSlugNamesTitle(u('hamlet-review-at-theatr-clwyd--bold'), 'Hamlet', 'Old Vic Theatre'), false);
  assert.equal(lib.urlSlugNamesTitle(u('cats-on-a-hot-tin-roof-review'), 'Cats', 'London Palladium'), false);
  assert.equal(lib.urlSlugNamesTitle(u('hamlet-review-at-theatr-clwyd--bold'), 'Hamlet', 'National Theatre'), false);
  assert.equal(lib.urlSlugNamesTitle(u('hamlet-review-at-the-olivier-national-theatre--bold'), 'Hamlet', 'National Theatre'), true);
  assert.equal(lib.urlSlugNamesTitle(u('review-roundup-hamlet-and-more'), 'Hamlet', 'Old Vic Theatre'), false);
  assert.equal(lib.urlSlugNamesTitle('not a url', 'Hamlet', 'Old Vic Theatre'), false);
});

test('matchGuardianResults: observer slot takes only The Observer publication (BRO-7998)', () => {
  const s = show({ title: 'The Lehman Trilogy', openingDate: '2018-07-12', venue: 'Piccadilly Theatre' });
  const r = (publication) => ({ webUrl: 'https://www.theguardian.com/stage/2018/jul/15/lehman', webTitle: 'The Lehman Trilogy review',
    webPublicationDate: '2018-07-15T07:00:00Z', fields: { headline: 'The Lehman Trilogy review', publication, bodyText: 'Piccadilly Theatre' }, tags: [{ id: 'tone/reviews' }] });
  assert.equal(lib.matchGuardianResults(s, [r('The Observer')], 'observer').length, 1);
  assert.equal(lib.matchGuardianResults(s, [r('The Guardian')], 'observer').length, 0);
  assert.equal(lib.matchGuardianResults(s, [r('The Observer')], 'guardian').length, 0);
  assert.equal(lib.matchGuardianResults(s, [r('The Observer')]).length, 0); // default stays guardian
  assert.throws(() => lib.matchGuardianResults(s, [], 'times'));
});

test('Guardian search: punctuated titles become a plain phrase, and a declared first run gets its own window and venue (BRO-9311)', () => {
  assert.equal(lib.guardianQueryTitle('2:22 A Ghost Story'), '2 22 A Ghost Story');
  assert.equal(lib.guardianQueryTitle('Heathers: The Musical'), 'Heathers The Musical');
  assert.equal(lib.guardianQueryTitle('[title of show]'), 'title of show');
  assert.equal(lib.guardianQueryTitle('Una Lucha Contra / A Fight Against'), 'Una Lucha Contra A Fight Against');
  assert.equal(lib.guardianQueryTitle("Abigail's Party"), "Abigail's Party");
  assert.equal(lib.guardianQueryTitle('Les Misérables'), 'Les Misérables');
  const s = show({ title: 'Chariots of Fire', openingDate: '2012-07-03', venue: 'Gielgud Theatre',
    priorRuns: [{ openingDate: '2012-05-23', closingDate: '2012-06-25', venue: 'Hampstead Theatre' }] });
  const w = lib.guardianWindows(s);
  assert.equal(w.length, 2);
  assert.ok(w[1].hi < w[0].lo, 'the first-run window stops before the West End window');
  const r = { webUrl: 'https://www.theguardian.com/stage/2012/may/22/chariots-of-fire-review', webTitle: 'Chariots of Fire – review',
    webPublicationDate: '2012-05-22T20:00:00Z', fields: { headline: 'Chariots of Fire – review', publication: 'The Guardian', standfirst: 'Hampstead Theatre, London' }, tags: [{ id: 'tone/reviews' }] };
  assert.equal(lib.matchGuardianResults(s, [r]).length, 0, 'not in the West End window');
  assert.equal(lib.matchGuardianResults(s, [r], 'guardian', w[1]).length, 1, 'found in the first-run window, naming the first house');
  assert.equal(lib.guardianWindows({ ...s, priorRuns: [{ ...s.priorRuns[0], inheritReviews: false }] }).length, 1);
});

test('guardianPass: a spent quota stops the pass, counts unsearched rows, and withholds their seasons however few (BRO-9311)', async () => {
  const mk = (id, season) => ({ id, season, missing: ['guardian'] });
  const rows = [...Array.from({ length: 30 }, (_, i) => mk(`a${i}`, '2020-2021')), mk('b0', '2021-2022'), mk('c0', '2022-2023')];
  const shows = new Map(rows.map(r => [r.id, show({ id: r.id, title: `Show ${r.id}`, openingDate: '2021-01-10' })]));
  let calls = 0;
  // 31 calls succeed, then the quota is gone: row 32 (season 2022-23) is the only one not searched.
  const search = async () => (++calls > 31 ? { status: 429 } : { status: 200, results: [] });
  const p = await lib.guardianPass({ rows, shows, slot: 'guardian', search });
  assert.equal(p.quotaSpent, true);
  assert.equal(p.asked, 32); assert.equal(p.failed, 1); assert.equal(p.ok, 31);
  assert.deepEqual(lib.passMarker('guardian', 2020, 2022, p.tally, p.blockedSeasons).seasons, ['2020-2021', '2021-2022']);
  // Quota gone at row 30 of a 30-row season: 1 of 30 unsearched (3%, under the 5% tolerance) still blocks it.
  calls = 0;
  const p2 = await lib.guardianPass({ rows, shows, slot: 'guardian', search: async () => (++calls > 29 ? { status: 429 } : { status: 200, results: [] }) });
  assert.deepEqual(lib.passMarker('guardian', 2020, 2022, p2.tally, p2.blockedSeasons), null);
  // A single burst 429 is retried and the pass carries on.
  calls = 0;
  const p3 = await lib.guardianPass({ rows, shows, slot: 'guardian', search: async () => (++calls === 3 ? { status: 429 } : { status: 200, results: [] }) });
  assert.equal(p3.quotaSpent, false); assert.equal(p3.failed, 0);
  // A punctuated title is searched as a plain phrase; a punctuation-only title is a failed lookup, never q="".
  const seen = [];
  const odd = new Map([['x', show({ id: 'x', title: '2:22 A Ghost Story', openingDate: '2021-08-03' })], ['y', show({ id: 'y', title: '?!', openingDate: '2021-08-03' })]]);
  const p4 = await lib.guardianPass({ rows: [mk('x', '2021-2022'), mk('y', '2021-2022')], shows: odd, slot: 'guardian', search: async (s, w, q) => { seen.push(q); return { status: 200, results: [] }; } });
  assert.deepEqual(seen, ['2 22 A Ghost Story']); assert.equal(p4.failed, 1);
});

test('matchGuardianResults: a first-run window with several similar results keeps the one naming the first house', () => {
  const s = show({ title: 'Chariots of Fire', openingDate: '2012-07-03', venue: 'Gielgud Theatre',
    priorRuns: [{ openingDate: '2012-05-23', closingDate: '2012-06-25', venue: 'Hampstead Theatre' }] });
  const w = lib.guardianWindows(s)[1];
  const r = (day, headline, standfirst, tone = 'tone/reviews', publication = 'The Guardian') => ({ webUrl: `https://www.theguardian.com/stage/2012/may/${day}/x${day}`, webTitle: headline,
    webPublicationDate: `2012-05-${day}T20:00:00Z`, fields: { headline, publication, standfirst }, tags: [{ id: tone }] });
  const results = [
    r('22', 'Chariots of Fire – review', 'Hampstead Theatre, London'),
    r('24', 'Chariots of Fire – review', 'Hampstead Theatre, London', 'tone/reviews', 'The Observer'), // Observer slot
    r('25', 'Chariots of Fire: the story behind the stage show', 'Hampstead Theatre', 'tone/features'),
    r('28', 'Chariots of Fire – review', 'Curve, Leicester'), // another production
    r('29', 'Ballet review roundup', 'Hampstead Theatre'),
  ];
  assert.deepEqual(lib.matchGuardianResults(s, results, 'guardian', w).map(h => h.date), ['2012-05-22']);
  assert.deepEqual(lib.matchGuardianResults(s, results, 'observer', w).map(h => h.date), ['2012-05-24']);
  // Two Guardian reviews both naming Hampstead are ambiguous: none is taken.
  assert.deepEqual(lib.matchGuardianResults(s, [...results, r('30', 'Chariots of Fire – review', 'Hampstead Theatre')], 'guardian', w), []);
});
