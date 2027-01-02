// BRO-10036: a website's re-import date must not hide a real review as "another production".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const require = createRequire(import.meta.url);
process.on('exit', require('../../scripts/lib/shows-json-fixture.js').useShowsFixture([]));
const L = require('../../scripts/lib/import-date-piles.js');
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

const show = (id, title, open, close, extra = {}) => ({ id, title, category: 'broadway', openingDate: open, previewsStartDate: open, closingDate: close, venue: 'Booth Theatre', cast: [], creativeTeam: [], ...extra });
const SHOWS = [
  show('thurgood-2008', 'Thurgood', '2008-04-30', '2008-08-17', { cast: [{ name: 'Laurence Fishburne' }] }),
  show('november-2008', 'November', '2008-01-17', '2008-07-13', { venue: 'Ethel Barrymore Theatre', cast: [{ name: 'Nathan Lane' }] }),
  show('xanadu-2007', 'Xanadu', '2007-07-10', '2008-09-28', { venue: 'Helen Hayes Theater', cast: [{ name: 'Kerry Butler' }] }),
  show('pal-joey-2008', 'Pal Joey', '2008-12-18', '2009-03-01', { venue: 'Studio 54', cast: [{ name: 'Stockard Channing' }, { name: 'Martha Plimpton' }] }),
  show('pal-joey-1976', 'Pal Joey', '1976-06-27', '1976-08-29', { venue: 'Circle in the Square Theatre', cast: [{ name: 'Joan Copeland' }] }),
];
const byId = Object.fromEntries(SHOWS.map((s) => [s.id, s]));
const DAY = 'April 22, 2014';
const review = (over = {}) => ({ outletId: 'variety', source: 'web-search', url: `https://variety.com/review/${Math.random()}`, publishDate: DAY, ...over });
const flagged = (over = {}) => review({ wrongProduction: true, wrongProductionNote: 'Date guard: review April 22, 2014 is 2067d after 2008-08-17 (close+7d) — likely different production', ...over });
const corpus = ['thurgood-2008', 'november-2008', 'xanadu-2007'].map((id) => ({ show: byId[id], review: review() }));
const piles = L.findImportDatePiles(corpus);
const decide = (id, r, p = piles) => L.decideImportDated({ review: r, show: byId[id], piles: p, sameTitle: L.sameTitleIndex(SHOWS)(byId[id]) });

test('one outlet, one date, three long-closed titles is an import date', () => {
  assert.deepEqual([...piles], ['outlet:variety|2014-04-22']);
});

test('copies of one review across productions of one title are not an import date', () => {
  const carol = [1994, 2001, 2019, 2022].map((y) => ({ show: show(`carol-${y}`, 'A Christmas Carol', `${y}-11-20`, `${y}-12-31`), review: review({ publishDate: '2025-11-26', url: 'https://x.com/carol' }) }));
  assert.equal(L.findImportDatePiles(carol).size, 0);
});

test('a busy day of current shows is not an import date', () => {
  const now = ['A', 'B', 'C', 'D'].map((t) => ({ show: show(t, t, '2014-04-20', '2014-09-01'), review: review() }));
  assert.equal(L.findImportDatePiles(now).size, 0);
});

test('a pile stays recognised once its dates were parked', () => {
  const parked = corpus.map(({ show: s, review: r }) => ({ show: s, review: { ...r, publishDate: null, importPublishDate: r.publishDate } }));
  assert.equal(L.findImportDatePiles(parked).size, 1);
});

test('review naming this run\'s cast is released, date parked, flag lifted, no blanket override', () => {
  const r = flagged({ dtliExcerpt: 'Laurence Fishburne instantly commands the stage' });
  const d = decide('thurgood-2008', r);
  assert.equal(d.action, 'release');
  L.applyImportDateRelease(r, d.why);
  assert.ok(!r.wrongProduction);
  assert.equal(r.wrongProductionNote, undefined);
  assert.equal(r.publishDate, null);
  assert.equal(r.importPublishDate, DAY);
  assert.equal(r.wrongProductionOverride, undefined);
});

test('nothing but the date to go on: the flag stands', () => {
  assert.deepEqual(decide('thurgood-2008', flagged({ fullText: 'A fine evening.' })), { action: 'keep', why: 'no-evidence' });
});

test('the 2008 Pal Joey review filed under 1976 stays hidden, and is released on 2008', () => {
  const byText = { dtliExcerpt: 'Stockard Channing and Martha Plimpton shine' };
  assert.equal(decide('pal-joey-1976', flagged(byText)).why, 'names-another-run');
  assert.equal(decide('pal-joey-2008', flagged(byText)).action, 'release');
  const byUrl = { url: 'http://weblogs.amny.com/stage/blog/2008/12/pal_joey.html' };
  assert.equal(decide('pal-joey-1976', flagged(byUrl)).why, 'url-date-outside-run');
  assert.equal(decide('pal-joey-2008', flagged(byUrl)).action, 'release');
});

test('an import date before this run opened still proves another production', () => {
  const later = show('thurgood-2020', 'Thurgood', '2020-01-01', '2020-05-01', { cast: [{ name: 'Laurence Fishburne' }] });
  assert.equal(L.decideImportDated({ review: flagged({ fullText: 'Laurence Fishburne' }), show: later, piles, sameTitle: [] }).action, 'none');
});

test('other verdicts are left standing', () => {
  const text = { dtliExcerpt: 'Laurence Fishburne commands the stage' };
  const kept = (over) => decide('thurgood-2008', flagged({ ...text, ...over })).action;
  assert.equal(kept({ wrongProductionNote: 'Cross-market: US outlet' }), 'keep');
  assert.equal(kept({ wrongProductionReason: 'dateless-revival' }), 'keep');
  assert.equal(kept({ humanReviewedWrongProduction: true }), 'keep');
  assert.equal(kept({ wrongShow: true }), 'keep');
  assert.equal(kept({ _locked: true }), 'keep');
  assert.equal(kept({ contentVerification: { wrongProduction: true, reasoning: 'reviews the London staging' } }), 'keep');
});

test('a content check that only repeats the import date does not count as a second opinion', () => {
  const cv = { wrongProduction: true, confidence: 'high', reasoning: 'Published April 30, 2008, not April 22, 2014 as expected.' };
  const at = (over) => decide('thurgood-2008', flagged({ dtliExcerpt: 'Laurence Fishburne', contentVerification: { ...cv, ...over } })).action;
  assert.equal(at({}), 'release');
  assert.equal(at({ isFilmTv: true }), 'keep');
  assert.equal(at({ reasoning: 'Reviews the 2014 film adaptation.' }), 'keep');
});

test('one article: a url month inside the run beats a later "page updated" date', () => {
  const none = new Set();
  const at = (url, date) => decide('thurgood-2008', flagged({ url, publishDate: date, dtliExcerpt: 'Laurence Fishburne' }), none).action;
  assert.equal(at('https://vulture.com/2008/05/thurgood.html', '2019-12-19'), 'release');
  assert.equal(at('https://vulture.com/2019/12/thurgood.html', '2019-12-19'), 'none');
  assert.equal(at('https://vulture.com/2008/09/thurgood.html', '2019-12-19'), 'none', 'url month after closing');
  assert.equal(at('https://vulture.com/thurgood.html', '2019-12-19'), 'none', 'a cast name does not make a real date wrong');
});

test('a made-up July 1 date: the url month or the text puts the review back on this run', () => {
  const s = show('sylvia-2015', 'Sylvia', '2015-10-27', '2016-01-03', { cast: [{ name: 'Annaleigh Ashford' }, { name: 'Matthew Broderick' }] });
  const at = (over) => L.decideDefaultedDate({ show: s, sameTitle: [], review: {
    outletId: 'towleroad', publishDate: null, wrongProduction: true,
    wrongProductionNote: 'Pre-opening guard: review dated 2015-07-01 is 90+ days before show starts 2015-10-27', ...over } }).action;
  assert.equal(at({ url: 'https://www.towleroad.com/2015/10/sylvia-review/' }), 'release');
  assert.equal(at({ url: 'https://www.towleroad.com/2015/03/sylvia/' }), 'keep', 'month before this run');
  assert.equal(at({ url: 'https://x.com/2015/sylvia' }), 'keep', 'year only and nothing in the text');
  assert.equal(at({ url: 'https://x.com/2015/sylvia', fullText: 'Annaleigh Ashford is a very good dog.' }), 'release');
  assert.equal(at({ url: 'https://x.com/2015/10/sylvia', wrongShow: true }), 'keep');
  assert.equal(at({ url: 'https://x.com/2015/10/sylvia', wrongProductionNote: 'Pre-opening guard: review dated 2015-06-30 is 90+ days before show starts 2015-10-27' }), 'none', 'a real date');
});

test('a full article that names nobody from the run is not released on the listing alone', () => {
  const grease = show('grease-2007', 'Grease', '2007-08-19', '2009-01-04', { cast: ['Max Crumm', 'Laura Osnes', 'Jenny Powers', 'Matthew Saldivar', 'Kirsten Wyatt'].map((name) => ({ name })) });
  const on = (over) => L.runEvidence({ review: { outletId: 'thr', source: 'dtli', publishDate: DAY, ...over }, show: grease, sameTitle: [] });
  assert.equal(on({ dtliExcerpt: 'Tackily produced.' }).ok, true);
  assert.equal(on({ fullText: 'Fox did Grease Live with a big cast and cameras. '.repeat(40) }).why, 'text-names-nobody-from-run');
});

test('release strips a byline that only the listing gave, and keeps a real one', () => {
  const rows = [...Array(25)].map(() => ({ review: { criticName: 'Ben Brantley', outletId: 'nytimes', source: 'web-search' } }));
  rows.push({ review: { criticName: 'Elysa Gardner', outletId: 'usatoday', source: 'web-search' } });
  const counts = L.bylineCounts(rows);
  const url = 'http://www.usatoday.com/2009-09-29-rain_N.htm';
  const fix = (over, siblings = []) => { const r = { criticName: 'Ben Brantley', outletId: 'usatoday', source: 'dtli', url, ...over }; L.repairReleased(r, { counts, siblings }); return r.criticName; };
  assert.equal(fix({}), 'Unknown');
  assert.equal(fix({}, [{ outletId: 'usatoday', criticName: 'Elysa Gardner', url: `${url}?csp=34`.replace('http:', 'https:') }]), 'Elysa Gardner');
  assert.equal(fix({ outletId: 'nytimes' }), 'Ben Brantley');
  assert.equal(fix({ source: 'web-search' }), 'Ben Brantley');
  assert.equal(fix({ fullText: 'By Ben Brantley. A fine evening.' }), 'Ben Brantley');
  assert.equal(fix({ criticName: 'Jane Newcomer' }), 'Jane Newcomer', 'no home elsewhere: nothing contradicts it');
});

test('release drops a star icon scraped off a listing page and asks for a new score', () => {
  const r = { outletId: 'timeout', scoreSource: 'star-icon', scoreConfidence: 'low', originalScore: '1/5', originalScoreNormalized: 20, assignedScore: 88, llmScore: { score: 81 } };
  assert.deepEqual(L.repairReleased(r, { counts: new Map() }), ['star-icon']);
  assert.equal(r.originalScore, null);
  assert.equal(r.originalScoreNormalized, null);
  assert.equal(r.scoreSource, 'star-icon-cleared');
  assert.equal(r.needsRescore, true);
  const real = { outletId: 'timeout', scoreSource: 'timeout-svg-stars', originalScore: '4/5' };
  assert.deepEqual(L.repairReleased(real, { counts: new Map() }), []);
});

test('nothing a release empties is put back by the push restore', () => {
  const { PROTECTED_FIELDS, isIntentionalClear } = require('../../scripts/lib/review-write-guard.js');
  const committed = flagged({ criticName: 'David Cote', outletId: 'timeout', source: 'bww-reviews', dtliExcerpt: 'Laurence Fishburne', contentTier: 'invalid', contentTierReason: 'Wrong production', incompleteReason: 'x',
    fullText: 'Laurence Fishburne commands the stage. '.repeat(60), scoreSource: 'star-icon', scoreConfidence: 'low', originalScore: '1/5', originalScoreNormalized: 20, assignedScore: 88, llmScore: { score: 81 } });
  const local = structuredClone(committed);
  L.applyImportDateRelease(local, 'names');
  L.repairReleased(local, { counts: new Map() });
  const empty = (v) => v == null || v === '';
  const back = PROTECTED_FIELDS.filter((f) => !empty(committed[f]) && empty(local[f]) && !isIntentionalClear(f, local, committed));
  assert.deepEqual(back, []);
  assert.notEqual(local.contentTierReason, 'Wrong production');
});

test('a hidden copy stays hidden when the same critic\'s review is already on the site', () => {
  const r = { outletId: 'timeout', criticName: 'Adam Feldman' };
  const shown = { outletId: 'timeout', criticName: 'Adam Feldman', assignedScore: 97 };
  assert.equal(L.alreadyShown(r, [shown]), true);
  assert.equal(L.alreadyShown(r, [{ ...shown, wrongProduction: true }, { ...shown, criticName: 'David Cote' }]), false);
  assert.equal(L.alreadyShown({ ...r, criticName: 'Unknown' }, [{ ...shown, criticName: 'Unknown' }]), false);
});

// The mirror case: the date came from the body or from an older production, the url and the text are this run's.
const leiter = { ...show('men-2018', 'Straight White Men', '2018-07-23', '2018-09-09'), cast: [{ name: 'Armie Hammer' }, { name: 'Josh Charles' }] };
const earlyReview = (over = {}) => ({ outletId: 'blog', criticName: 'Samuel L. Leiter', publishDate: '2014-11-15', url: 'http://x.com/2018/08/review-straight-white-men.html', wrongProduction: true,
  wrongProductionNote: 'Date guard: review 2014-11-15 is 1302d before 2018-06-30 (preview/open) — likely different production', fullText: 'Armie Hammer and Josh Charles play brothers in this staging. '.repeat(40), ...over });
const early = (over) => L.decideEarlyDated({ review: earlyReview(over), show: leiter, sameTitle: [] });

test('a date years before the run gives way to a url month inside it when the text names this run', () => {
  assert.equal(early().action, 'release');
  assert.equal(early({ fullText: 'Another cast entirely plays the brothers in this staging. '.repeat(40) }).action, 'keep');
  assert.equal(early({ fullText: '', dtliExcerpt: 'Armie Hammer and Josh Charles' }).action, 'keep');
  assert.equal(early({ url: 'http://x.com/2014/11/review-straight-white-men.html' }).action, 'none');
  assert.equal(early({ url: 'https://nystagereview.com/2018/08/season-preview.html' }).action, 'none');
  assert.equal(early({ url: 'http://x.com/2018/08/armie-hammer-interview-review.html' }).action, 'none');
  assert.equal(early({ publishDate: '2018-07-10', wrongProductionNote: 'Review published 13 days before show opened — likely' }).action, 'none');
  assert.equal(early({ url: 'http://x.com/2018/07/01/review-men.html' }).action, 'none');
  assert.equal(early({ contentVerification: { wrongProduction: true, reasoning: 'Reviews the 2014 staging, not this one.' } }).action, 'keep');
  assert.equal(early({ fullText: 'An older staging, long before the Booth took the play. '.repeat(40) }).action, 'keep');
  assert.equal(early({ wrongProductionReason: 'anticipatory_pre_opening_post' }).action, 'keep');
});

test('a correct stored date survives when only an old url was behind the flag', () => {
  const r = earlyReview({ publishDate: '2018-08-01', wrongProductionNote: 'Auto-flagged: URL date 2014-11-15 is 1302 days before show earliest date 2018-06-30.' });
  const d = L.decideEarlyDated({ review: r, show: leiter, sameTitle: [] });
  assert.equal(d.keepDate, true);
  L.applyImportDateRelease(r, d.why, d);
  assert.equal(r.publishDate, '2018-08-01');
  assert.equal(r.wrongProduction, undefined);
  const late = L.decideEarlyDated({ review: { ...r, wrongProduction: true, publishDate: '2021-01-01', wrongProductionNote: 'Auto-flagged: URL date 2014-11-15 is 1302 days before show earliest date 2018-06-30.' }, show: leiter, sameTitle: [] });
  assert.equal(late.keepDate, false);
});

test('a made-up July 1 of another year is not lifted by an import date stored since', () => {
  const at = (y) => decide('thurgood-2008', review({ wrongProduction: true, wrongProductionNote: `Pre-opening guard: review dated ${y}-07-01 is 90+ days before show starts 2008-04-12`, fullText: 'Laurence Fishburne at the Booth Theatre' })).action;
  assert.equal(at(2008), 'release');
  assert.equal(at(2006), 'keep');
});

test('the older production\'s critic does not come along, and the same page is not shown twice', () => {
  const r = earlyReview({ source: 'dtli', criticName: 'Ben Brantley' });
  L.repairReleased(r, { counts: new Map(), early: true });
  assert.equal(r.criticName, 'Unknown');
  assert.equal(r.importedCriticName, 'Ben Brantley');
  const twin = { outletId: 'blog', criticName: 'Jesse Green', url: 'https://www.x.com/2018/08/review-straight-white-men.html', assignedScore: 80 };
  assert.equal(L.alreadyShown(earlyReview(), [twin], { early: true }), true);
  assert.equal(L.alreadyShown(earlyReview(), [twin]), false);
});

test('a corrected date is judged on its own, not on the one parked before it', () => {
  const r = review({ importPublishDate: DAY, publishDate: '2015-02-03' });
  assert.equal(L.isImportDated(r, piles), false);
});

const stranded = (over = {}) => review({ publishDate: undefined, wrongProduction: true, _wrongProductionReason: 'URL matches pal-joey-1976 (year-based)', fullText: 'Stockard Channing and Martha Plimpton shine in this revival.', ...over });
const place = (r, shownElsewhere = false, id = 'pal-joey-2008') => L.decideStranded({ review: r, show: byId[id], piles, sameTitle: L.sameTitleIndex(SHOWS)(byId[id]), shownElsewhere });

test('a review hidden as another show\'s page comes back when no page shows it and it names this cast', () => {
  const r = stranded();
  const d = place(r);
  assert.equal(d.action, 'release');
  L.applyImportDateRelease(r, d.why, d);
  assert.ok(!r.wrongProduction && !r._wrongProductionReason);
  assert.match(r.wrongProductionAutoCleared, /^stranded copy: names \(was: URL matches pal-joey-1976/);
});

test('a stranded copy stays hidden when the other show has it, on weak evidence, or under any other verdict', () => {
  assert.equal(place(stranded(), true).action, 'none');
  assert.notEqual(place(stranded({ fullText: 'A fine evening.' })).action, 'release');
  assert.notEqual(place(stranded({ fullText: 'Joan Copeland and friends.' })).action, 'release');
  assert.notEqual(place(stranded({ publishDate: '2012-05-01' })).action, 'release');
  assert.equal(place(stranded({ wrongProductionNote: 'names the 1976 venue' })).action, 'none');
  assert.equal(place(stranded({ contentVerification: { wrongProduction: true, reasoning: 'an older staging' } })).why, 'content-check-says-other');
  assert.equal(place(stranded({ isCombinedReview: true })).action, 'none');
  assert.equal(place(stranded({ wrongProduction: false })).action, 'none');
});

test('a url month alone does not settle which copy is right', () => {
  assert.equal(place(stranded({ fullText: '', url: 'https://x.com/2008/12/review-pal-joey' })).action, 'keep');
});

test('a parked body found to be some other page stays parked when the flag is lifted', () => {
  const junk = 'Capturing stage drama: theater photography tips. '.repeat(20);
  const r = stranded({ fullText: null, bwwExcerpt: 'Stockard Channing and Martha Plimpton shine.', wrongFullText: junk, misattributedFullText: true, showNotMentioned: true });
  const d = place(r);
  assert.equal(d.action, 'release');
  L.applyImportDateRelease(r, d.why, d);
  assert.equal(r.fullText, null);
  assert.equal(r.wrongFullText, junk);
});

test('a copy already tied to its run wins the page back from a year guess', () => {
  const r = stranded({ publishDate: null, importPublishDate: DAY });
  assert.equal(place(r, true).action, 'release');
});

test('the year guess never hides a copy tied to its run, and hides the other one instead', () => {
  const { pickOwner } = require('../../scripts/lib/cross-show-owner.js');
  const { shouldSkipCrossShowUrlFlag } = require('../../scripts/lib/review-guards.js');
  const dates = { 'blithe-2009': { openingDate: '2009-03-15' }, 'blithe-2014': { openingDate: '2014-03-18' } };
  const own = { publishDate: null, importPublishDate: DAY, wrongProductionAutoCleared: 'import, update or defaulted date: names (was: x)' };
  const guess = { publishDate: DAY };
  const copies = (a) => [{ showId: 'blithe-2009', file: 'variety--unknown.json', data: a }, { showId: 'blithe-2014', file: 'variety--unknown.json', data: guess }];
  assert.equal(pickOwner(copies(own), dates, 'variety.com/x').showId, 'blithe-2009');
  assert.equal(pickOwner(copies({ publishDate: null }), dates, 'variety.com/x').showId, 'blithe-2014');
  assert.equal(shouldSkipCrossShowUrlFlag(own), true);
  assert.equal(shouldSkipCrossShowUrlFlag(guess), false);
});

test('a year in the show title is not read as the page date', () => {
  const { pickOwner } = require('../../scripts/lib/cross-show-owner.js');
  const dates = { 'then-1984': { title: '1984', openingDate: '1984-05-01' }, 'now-2017': { title: '1984', openingDate: '2017-06-22' } };
  const copy = (showId, critic) => ({ showId, file: `variety--${critic}.json`, data: {} });
  assert.equal(pickOwner([copy('then-1984', 'unknown'), copy('now-2017', 'jo-doe')], dates, 'variety.com/1984/review').showId, 'now-2017');
});

test('a hidden copy stays hidden when the outlet already shows the same words under another name', () => {
  const words = 'Stockard Channing and Martha Plimpton shine in a revival that '.repeat(8);
  assert.equal(L.alreadyShown({ outletId: 'variety', criticName: 'A', fullText: words }, [{ outletId: 'variety', criticName: 'B', assignedScore: 60, fullText: words }]), true);
  assert.equal(L.alreadyShown({ outletId: 'variety', criticName: 'A', fullText: null, wrongFullText: words }, [{ outletId: 'variety', criticName: 'B', assignedScore: 60, fullText: words }]), true);
});

test('url dates: slash, dash, compact and US forms; article ids are ignored', () => {
  assert.deepEqual(L.urlYearMonth('http://a.com/blog/2008/12/x.html'), { year: 2008, month: 12 });
  assert.deepEqual(L.urlYearMonth('http://a.com/reviews/2008-01-10-mermaid_N.htm'), { year: 2008, month: 1 });
  assert.deepEqual(L.urlYearMonth('http://news.yahoo.com/s/ap/20090426/x'), { year: 2009, month: 4 });
  assert.deepEqual(L.urlYearMonth('http://www.nypost.com/seven/01182008/x'), { year: 2008, month: 1 });
  assert.equal(L.urlYearMonth('http://a.com/reviews/1984-2/', { title: '1984' }), null, 'title year');
  assert.equal(L.urlYearMonth('http://a.com/x?d=2008/12/01'), null, 'query string');
  assert.equal(L.urlYearMonth('http://a.com/x/05112008/'), null, 'day-first or an id');
  assert.equal(L.urlYearMonth('http://www.variety.com/review/VE1117939837.html'), null);
  assert.deepEqual(L.urlYearMonth('https://a.com/news/2013/mar/20/theater-x/'), { year: 2013, month: 3 }, 'month as a word');
  assert.deepEqual(L.urlYearMonth('https://a.com/stage/2014/Oct/08/x'), { year: 2014, month: 10 });
  assert.equal(L.urlYearMonth('https://a.com/2013/marvellous/20/'), null, 'a word that only starts like a month');
  assert.equal(L.urlYearMonth('http://web.archive.org/web/20100417211256/http://a.com/x'), null);
});

test('end to end: the date flagger lifts the flags and a second run changes nothing', (t) => {
  const dir = require('../../scripts/lib/tmpdir-for-tests.js').makeTmpDir(t, 'import-date-');
  const texts = join(dir, 'review-texts');
  const names = { 'thurgood-2008': 'Laurence Fishburne', 'november-2008': 'Nathan Lane', 'xanadu-2007': 'Kerry Butler' };
  for (const [id, name] of Object.entries(names)) {
    mkdirSync(join(texts, id), { recursive: true });
    writeFileSync(join(texts, id, 'variety--unknown.json'), JSON.stringify(flagged({ showId: id, outlet: 'Variety', dtliExcerpt: `${name} is a joy.` })));
  }
  writeFileSync(join(dir, 'shows.json'), JSON.stringify({ shows: SHOWS }));
  const run = () => {
    const r = spawnSync('node', [join(ROOT, 'scripts/flag-wrong-production-by-date.js'), '--apply'], { env: { ...process.env, REVIEW_TEXTS_DIR: texts, SHOWS_PATH: join(dir, 'shows.json') }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return Object.keys(names).map((id) => readFileSync(join(texts, id, 'variety--unknown.json'), 'utf8'));
  };
  const first = run();
  for (const raw of first) {
    const d = JSON.parse(raw);
    assert.ok(!d.wrongProduction, 'flag lifted');
    assert.ok(!d.publishDate);
    assert.equal(d.importPublishDate, DAY);
  }
  assert.deepEqual(run(), first);
});

test('end to end: a page hidden on both shows comes back on one, never while another show displays it', (t) => {
  const dir = require('../../scripts/lib/tmpdir-for-tests.js').makeTmpDir(t, 'stranded-');
  const twin = (id, title, open, close) => show(id, title, open, close, { cast: [{ name: 'Ann Alpha' }, { name: 'Bob Beta' }] });
  const shows = [...SHOWS, twin('alpha-2001', 'Alpha', '2001-01-10', '2001-05-01'), twin('beta-2003', 'Beta', '2003-01-10', '2003-05-01')];
  writeFileSync(join(dir, 'shows.json'), JSON.stringify({ shows }));
  const put = (id, url, over) => {
    mkdirSync(join(dir, 'review-texts', id), { recursive: true });
    writeFileSync(join(dir, 'review-texts', id, `${over.criticName}.json`), JSON.stringify({ showId: id, outletId: 'variety', outlet: 'Variety', url, ...over }));
  };
  const hidden = (to, criticName) => ({ criticName, wrongProduction: true, _wrongProductionReason: `URL matches ${to} (year-based)`, bwwExcerpt: 'Ann Alpha and Bob Beta shine.' });
  put('alpha-2001', 'https://v.com/both', hidden('beta-2003', 'both'));
  put('beta-2003', 'https://v.com/both', hidden('alpha-2001', 'both'));
  put('alpha-2001', 'https://v.com/shown', hidden('beta-2003', 'shown'));
  put('beta-2003', 'https://v.com/shown', { criticName: 'shown', assignedScore: 70, bwwExcerpt: 'Ann Alpha and Bob Beta shine.' });
  // Year-guess flag on a record that still carries the import date: neither fault may shield the other.
  for (const [id, who] of [['thurgood-2008', 'Laurence Fishburne'], ['november-2008', 'Nathan Lane'], ['xanadu-2007', 'Kerry Butler'], ['pal-joey-2008', 'Stockard Channing with Martha Plimpton']]) put(id, `https://v.com/${id}`, { criticName: 'dated', publishDate: DAY, wrongProduction: true, _wrongProductionReason: 'URL matches other-1990 (year-based)', bwwExcerpt: `${who} is a joy.` });
  const r = spawnSync('node', [join(ROOT, 'scripts/flag-wrong-production-by-date.js'), '--apply'], { env: { ...process.env, REVIEW_TEXTS_DIR: join(dir, 'review-texts'), SHOWS_PATH: join(dir, 'shows.json') }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const isHidden = (id, c) => JSON.parse(readFileSync(join(dir, 'review-texts', id, `${c}.json`), 'utf8')).wrongProduction === true;
  assert.equal(isHidden('alpha-2001', 'both'), false);
  assert.equal(isHidden('beta-2003', 'both'), true);
  assert.equal(isHidden('alpha-2001', 'shown'), true);
  assert.equal(isHidden('pal-joey-2008', 'dated'), false);
});

test('an import date inside a run does not shelter a review whose address ends in an older year', (t) => {
  const { evaluateAddressYearGuard: G } = L;
  const now = show('aladdin-2014x', 'Aladdin', '2014-04-01', '2014-12-01');
  const old = (over) => ({ review: review({ url: 'https://variety.com/reviews/aladdin-the-old-vic-2004', ...over }), show: now, piles });
  assert.equal(G(old()).flag, true, 'import date');
  assert.equal(G(old({ publishDate: null })).flag, true, 'no date');
  assert.equal(G(old({ publishDate: '2014-04-03' })).flag, false, 'a real date wins');
  assert.equal(G(old({ url: 'https://variety.com/reviews/aladdin-2012' })).flag, false, 'tryout two years earlier');
  assert.equal(G(old({ url: 'https://variety.com/2004/reviews/aladdin' })).flag, false, 'only a closing year');
  assert.equal(G({ ...old(), show: { ...now, priorRuns: [{ openingDate: '2004-12-01' }] } }).flag, false, 'declared earlier run');
  assert.equal(G(old({ url: 'https://variety.com/2014/04/02/what-war-looked-like-in-2004/' })).flag, false, 'a year of this run in the address');
  assert.equal(G(old({ url: 'https://variety.com/what-feminism-looked-like-in-1928/' })).flag, false, 'the year the story is set');
  assert.equal(G({ ...old(), show: { ...now, title: 'Summer, 2004' } }).flag, false, 'year in the title');

  const dir = require('../../scripts/lib/tmpdir-for-tests.js').makeTmpDir(t, 'address-year-');
  const at = (id) => join(dir, 'review-texts', id, 'variety--unknown.json');
  for (const [id, r] of [['aladdin-2014x', old({ publishDate: null, outlet: 'Variety', assignedScore: 58 }).review], ['thurgood-2008', review({ publishDate: '2008-05-01', outlet: 'Variety' })]]) {
    mkdirSync(dirname(at(id)), { recursive: true });
    writeFileSync(at(id), JSON.stringify({ showId: id, ...r }));
  }
  writeFileSync(join(dir, 'shows.json'), JSON.stringify({ shows: [...SHOWS, now] }));
  const run = () => {
    const r = spawnSync('node', [join(ROOT, 'scripts/flag-wrong-production-by-date.js'), '--apply'], { env: { ...process.env, REVIEW_TEXTS_DIR: join(dir, 'review-texts'), SHOWS_PATH: join(dir, 'shows.json') }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return readFileSync(at('aladdin-2014x'), 'utf8');
  };
  const first = run();
  assert.equal(JSON.parse(first).wrongProductionReason, 'address-year-before-run');
  assert.equal(run(), first, 'stays hidden on the next run');
  assert.ok(!JSON.parse(readFileSync(at('thurgood-2008'), 'utf8')).wrongProduction);

  const { recoverCandidate } = require('../../scripts/lib/verify-recover-candidate.js');
  assert.equal(recoverCandidate({ ...JSON.parse(first), fullText: 'x'.repeat(500) }), null, 'a model reading the text cannot undo it');
  assert.ok(recoverCandidate({ ...JSON.parse(first), wrongProductionReason: 'other', fullText: 'x'.repeat(500) }));
  writeFileSync(at('aladdin-2014x'), JSON.stringify({ ...JSON.parse(first), publishDate: '2014-04-03' }));
  assert.ok(!JSON.parse(run()).wrongProduction, 'a real date lifts it');
});

// BRO-10427: a student paper's Romeo and Juliet ran 18 days after the closing and was hidden on its date alone.
const LATE = show('romeo-2026', 'Romeo and Juliet', '2026-03-31', '2026-06-20', { category: 'west-end', venue: 'Harold Pinter Theatre', cast: [{ name: 'Sadie Sink' }], creativeTeam: [{ name: 'Robert Icke', role: 'Director' }] });
const FILL = 'The staging moves quickly and the crowd around me held its breath for most of the second half. '.repeat(18);
const OURS = `Robert Icke directs Sadie Sink in this Romeo and Juliet, which ran until June 20 at the Harold Pinter Theatre. ${FILL}`;
const lateReview = (over = {}) => ({ outletId: 'theboar', url: 'https://theboar.org/2026/07/romeo/', publishDate: '2026-07-08', fullText: OURS, wrongProduction: true, wrongProductionNote: 'Date guard: review 2026-07-08 is 11d after 2026-06-20 (close+7d) — likely different production', ...over });
const late = (r, rivals = []) => L.decideLateReview({ review: r, show: LATE, sameTitle: rivals });

test('a late review that names this run\'s people and theatre is released with its date kept', () => {
  const d = late(lateReview());
  assert.equal(d.action, 'release');
  assert.equal(d.keepDate, true);
  const r = lateReview();
  L.applyImportDateRelease(r, d.why, d);
  assert.notEqual(r.wrongProduction, true);
  assert.equal(r.publishDate, '2026-07-08');
});

test('a review not flagged yet gets the same answer, so the guard never hides it', () => {
  assert.equal(late(lateReview({ wrongProduction: undefined, wrongProductionNote: undefined })).action, 'release');
});

test('late reviews of something else stay hidden', () => {
  const why = (over, rivals) => late(lateReview(over), rivals).action;
  assert.notEqual(why({ fullText: `Sadie Sink and Robert Icke return, now playing in Edinburgh. ${FILL}` }), 'release', 'no theatre named');
  assert.notEqual(why({ fullText: `Seen in a movie theater: the filmed production by Robert Icke, which ran until June 20 at the Harold Pinter Theatre. ${FILL}` }), 'release', 'a screening');
  assert.notEqual(why({ fullText: `A new cast, now playing at the Harold Pinter Theatre. ${FILL}` }), 'release', 'names nobody from the run');
  assert.notEqual(why({ publishDate: '2026-12-01' }), 'release', 'months later');
  assert.notEqual(why({ wrongProductionNote: 'Checked by hand: this is the tour' }), 'release', 'flag has another basis');
  assert.notEqual(why({ contentVerification: { wrongArticle: true } }), 'release', 'content check says another article');
  const transfer = show('romeo-tour', 'Romeo and Juliet', '2026-07-01', '2026-09-01', { venue: 'Lowry', creativeTeam: [{ name: 'Robert Icke', role: 'Director' }] });
  assert.notEqual(why({}, [transfer]), 'release', 'same staging is playing elsewhere');
  const unrelated = show('romeo-park', 'Romeo and Juliet', '2026-06-11', '2026-06-28', { venue: 'Delacorte Theater', creativeTeam: [{ name: 'Saheem Ali', role: 'Director' }] });
  assert.equal(why({}, [unrelated]), 'release', 'another city\'s staging does not block it');
});

test('a hand-read review is released, its re-import date dropped, and stays released if the date returns', () => {
  const s = show('hughie-2016', 'Hughie', '2016-02-25', '2016-03-27');
  const file = 'hollywood-reporter--david-rooney.json';
  const note = 'Date guard: review October 26, 2016 is 206d after 2016-03-27 (close+7d) — likely different production';
  const r = { url: 'https://x.com/hughie', publishDate: 'October 26, 2016', fullText: FILL, wrongProduction: true, wrongProductionNote: note };
  const go = (file2) => L.decideLateReview({ review: r, show: s, sameTitle: [], file: file2 });
  assert.notEqual(go('someone-else.json').action, 'release');
  const d = go(file);
  assert.equal(d.action, 'release');
  L.applyImportDateRelease(r, d.why, d);
  assert.equal(r.publishDate, null);
  assert.notEqual(r.wrongProduction, true);
  r.publishDate = '2016-10-26T09:00:00';
  const { evaluateLateDateGuard } = require('../../scripts/lib/review-guards.js');
  assert.equal(evaluateLateDateGuard(r, { ...s, status: 'closed' }).exclude, false, 'the rebuild leaves it alone too');
  assert.equal(go(file).action, 'release');
  assert.equal(L.decideLateReview({ review: { ...r, wrongProduction: true, wrongProductionNote: 'Checked by hand: the tour' }, show: s, sameTitle: [], file }).action === 'release', false);
});

test('end to end: a late review of this run is never hidden, one of another staging is', (t) => {
  const dir = require('../../scripts/lib/tmpdir-for-tests.js').makeTmpDir(t, 'late-review-');
  const at = (f) => join(dir, 'review-texts', LATE.id, f);
  mkdirSync(join(dir, 'review-texts', LATE.id), { recursive: true });
  const hughie = show('hughie-2016', 'Hughie', '2016-02-25', '2016-03-27');
  writeFileSync(join(dir, 'shows.json'), JSON.stringify({ shows: [...SHOWS, LATE, hughie] }));
  const read = join(dir, 'review-texts', 'hughie-2016', 'hollywood-reporter--david-rooney.json');
  mkdirSync(dirname(read), { recursive: true });
  writeFileSync(read, JSON.stringify({ showId: 'hughie-2016', outletId: 'hollywood-reporter', outlet: 'The Hollywood Reporter', url: 'https://x.com/h', fullText: FILL, publishDate: '2016-10-26T09:00:00' }));
  const fresh = (over) => JSON.stringify(lateReview({ showId: LATE.id, outlet: 'The Boar', wrongProduction: undefined, wrongProductionNote: undefined, ...over }));
  writeFileSync(at('ours--a.json'), fresh({}));
  writeFileSync(at('other--b.json'), fresh({ url: 'https://x.com/b', fullText: `A new company plays it in York, until 9 July. ${FILL}` }));
  const run = () => spawnSync('node', [join(ROOT, 'scripts/flag-wrong-production-by-date.js'), '--apply'], { env: { ...process.env, REVIEW_TEXTS_DIR: join(dir, 'review-texts'), SHOWS_PATH: join(dir, 'shows.json') }, encoding: 'utf8' });
  const r = run();
  assert.equal(r.status, 0, r.stderr);
  const once = readFileSync(read, 'utf8');
  assert.equal(JSON.parse(once).publishDate, null, 'hand-read: a returned false date is dropped though nothing is flagged');
  assert.equal(JSON.parse(once).allowLateDate, true);
  run();
  assert.equal(readFileSync(read, 'utf8'), once, 'second run changes nothing');
  assert.ok(!JSON.parse(readFileSync(at('ours--a.json'), 'utf8')).wrongProduction);
  assert.equal(JSON.parse(readFileSync(at('other--b.json'), 'utf8')).wrongProduction, true);
});

test('a copy also hidden as another show\'s page is not released here', () => {
  assert.notEqual(late(lateReview({ _wrongProductionReason: 'Same URL correctly belongs in romeo-park' })).action, 'release');
  assert.notEqual(late(lateReview({ fullText: `Robert Icke and Sadie Sink, at the Harold Pinter Theatre, lead them to march on. ${FILL}` })).action, 'release', 'no line about the run');
});

test('another verdict beats the hand-read list', () => {
  const s = show('hughie-2016', 'Hughie', '2016-02-25', '2016-03-27');
  const base = { url: 'https://x.com/hughie', publishDate: '2016-10-26', fullText: 'short', wrongProduction: true, wrongProductionNote: 'Date guard: review 2016-10-26 is 206d after 2016-03-27 (close+7d) — likely different production' };
  const act = (over) => L.decideLateReview({ review: { ...base, ...over }, show: s, sameTitle: [], file: 'hollywood-reporter--david-rooney.json' }).action;
  assert.equal(act({}), 'release');
  for (const over of [{ wrongArticle: true }, { wrongAttribution: true }, { wrongShow: true }, { humanReviewedWrongProduction: true }, { _locked: true }, { wrongProductionReason: 'prior-run-republish' }]) assert.notEqual(act(over), 'release', JSON.stringify(over));
});

// BRO-9677: TheaterMania's review of the 2012 An Enemy of the People carried the 2024 revival listing's date.
test('a ruling put the review on this run: a date over a year past the closing is dropped, the review stays', () => {
  const cleared = (over = {}) => review({ publishDate: 'March 18th, 2024', dateSource: 'html-archive', wrongProduction: false, wrongProductionManualClear: true, approvedFixes: [{ field: 'wrongProductionManualClear', newValue: true }], ...over });
  const check = (over, id = 'pal-joey-2008', extra = {}) => L.decideClearedFalseDate({ review: cleared(over), show: { ...byId[id], ...extra } });
  const verdict = check();
  assert.equal(verdict.action, 'release');
  const r = cleared();
  L.applyImportDateRelease(r, verdict.why, verdict);
  assert.equal(r.publishDate, null);
  assert.equal(r.importPublishDate, 'March 18th, 2024');
  assert.equal(r.wrongProduction, false);
  assert.equal(r.wrongProductionManualClear, true);
  assert.equal(L.decideClearedFalseDate({ review: r, show: byId['pal-joey-2008'] }).action, 'none', 'settles in one pass');

  assert.equal(check({ publishDate: '2009-09-01' }).action, 'none', 'months late can be a real archive date');
  assert.equal(check({ wrongProductionManualClear: undefined }).action, 'none', 'no ruling: the date guard decides');
  assert.equal(check({ approvedFixes: undefined }).action, 'none', 'a script set the clear: the date may be what refutes it');
  assert.equal(check({ wrongProduction: true }).action, 'none');
  assert.equal(check({ _locked: true }).action, 'none');
  assert.equal(check({}, 'pal-joey-2008', { closingDate: null }).action, 'none');
  assert.equal(check({}, 'pal-joey-2008', { priorRuns: [{ openingDate: '2024-03-10', closingDate: '2024-06-23' }] }).action, 'none', 'a declared run holds the date');
});

test('end to end: the date flagger drops the false date of a cleared review, which its own skip used to hide', (t) => {
  const dir = require('../../scripts/lib/tmpdir-for-tests.js').makeTmpDir(t, 'cleared-date-');
  const file = join(dir, 'review-texts', 'pal-joey-2008', 'variety--a-critic.json');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ showId: 'pal-joey-2008', outletId: 'variety', outlet: 'Variety', criticName: 'A Critic', url: 'https://variety.com/review/pal-joey', publishDate: '2024-03-18', wrongProduction: false, wrongProductionManualClear: true, scoreSource: 'star-icon', originalScore: '4/5', approvedFixes: [{ field: 'wrongProductionManualClear', newValue: true }] }));
  writeFileSync(join(dir, 'shows.json'), JSON.stringify({ shows: SHOWS }));
  const run = () => {
    const r = spawnSync('node', [join(ROOT, 'scripts/flag-wrong-production-by-date.js'), '--apply'], { env: { ...process.env, REVIEW_TEXTS_DIR: join(dir, 'review-texts'), SHOWS_PATH: join(dir, 'shows.json') }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return readFileSync(file, 'utf8');
  };
  const first = run();
  const after = JSON.parse(first);
  assert.equal(after.publishDate ?? null, null);
  assert.equal(after.importPublishDate, '2024-03-18');
  assert.equal(after.wrongProduction, false);
  assert.equal(after.originalScore, '4/5', 'only the date changes on a review that was already public');
  assert.equal(run(), first, 'a second run changes nothing');
});
