// BRO-10182: reading a review page's own printed rating at any outlet.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
process.on('exit', require('../../scripts/lib/shows-json-fixture.js').useShowsFixture([{ id: 'x-off-west-end-2026', title: 'X' }]));
const { ratingView, countRuns } = require('../../scripts/lib/page-rating-view.js');
const { parseReply, decide, evidenceOnPage } = require('../../scripts/lib/page-rating-vote.js');
const P = require('../../scripts/lib/page-rating-policy.js');

const prose = 'The evening moves slowly and the two leads do what they can with a thin script about a mother and her daughter. '.repeat(12);
const page = ({ before = '', after = '', rest = '' }) => `<html><head><title>Backstroke review</title></head><body>
<nav>★★★★★ our top shows</nav><article><h1>Backstroke, Donmar Warehouse</h1>${before}<p>${prose}</p>${after}</article>${rest}</body></html>`;

test('stars in a related-posts list are not this review\'s rating (The Reviews Hub, Backstroke)', () => {
  const related = `<section class="related-posts"><h4>Related Posts</h4><article class="l-post"><h4><a href="/x">The Scottish Christmas Songbook</a></h4>
    <span class="star-rating"><span class="main-stars"><span style="width: 80%;"><strong class="rating">8</strong></span></span></span></article></section>`;
  const r = ratingView(page({ rest: related }), 'Backstroke');
  assert.equal(r.hasRatingMarkup, false);
  assert.doesNotMatch(r.view, /80%|Scottish|our top shows/);
});

test('a list under a "Latest reviews" heading goes even without a telling class name', () => {
  const r = ratingView(page({ rest: '<div><h3>Latest reviews</h3><ul><li>Peter Pan ★★★★</li><li>Dracula ★★</li></ul></div>' }), 'Backstroke');
  assert.doesNotMatch(r.view, /Peter Pan|Dracula/);
});

test('the review\'s own rating survives as text, icons, filled bar and image', () => {
  assert.match(ratingView(page({ after: '<p>★★★☆☆</p>' }), 'Backstroke').view, /★★★☆☆ \(3 filled, 2 empty\)/);
  assert.match(ratingView(page({ before: '<div class="article-rating"><span class="icon-star-full"></span><span class="icon-star-full"></span><span class="icon-star-full is-empty"></span></div>' }), 'Backstroke').view,
    /icon-star-full⟧\(×2\) ⟦span class=icon-star-full is-empty⟧/);
  assert.match(ratingView(page({ after: '<img src="/i/3-Star-Rating.png?x=1">' }), 'Backstroke').view, /img=3-Star-Rating\.png/);
  assert.match(ratingView(page({ after: '<div class="stars"><span class="stars-on" style="width:60%"></span></div>' }), 'Backstroke').view, /filled=60%/);
});

test('a rating box in a utility class called bg-body-secondary is kept (WhatsOnStage)', () => {
  const box = '<div id="article-star-rating-container" class="d-flex bg-body-secondary"><div class="rating-star-container"><img src="yellow.png" alt="Star"></div><div class="rating-star-container"><img src="yellow.png" alt="Star"></div><div class="rating-star-container"><img src="star-grey.png" alt="Star"></div></div>';
  const { view } = ratingView(page({ before: box }), 'Backstroke');
  assert.match(view, /⟦img label=Star⟧\(×2\)/);
  assert.match(view, /star-grey\.png/);
});

test('a star icon drawn inside another star icon counts as its own (London Theatre Reviews, Darkling)', () => {
  const S = '<i class="fa fa-star"> </i>';
  const nested = `<h3>${S}${S}${S}<i class="fa fa-star">${S} </i></h3>`;
  assert.match(ratingView(page({ after: nested }), 'Backstroke').view, /fa-star⟧\(×5\)/);
  const half = `<h3>${S}<i class="fa fa-star"><i class="fa fa-star-half-o"> </i> </i></h3>`;
  assert.match(ratingView(page({ after: half }), 'Backstroke').view, /fa-star⟧\(×2\) ⟦i class=fa-star-half-o⟧/);
  const empty = `<h3>${S}${S}<i class="fa fa-star"><i class="fa fa-star-o"> </i> </i><i class="fa fa-star-o"> </i></h3>`;
  assert.match(ratingView(page({ after: empty }), 'Backstroke').view, /fa-star⟧\(×3\) ⟦i class=fa-star-o⟧\(×2\)/);
});

test('runs are counted for the models', () => {
  assert.match(countRuns('Verdict: ★★★★½'), /\(4\.5 filled\)/);
  assert.match(countRuns('Our rating: *** '), /\(3 asterisks\)/);
  assert.equal(countRuns('a *very* good night'), 'a *very* good night');
});

const yes = (rating, scale, evidence) => ({ rating, scale, evidence });
test('a rating counts only when every answering model agrees and the evidence is on the page', () => {
  const view = 'text ★★★★ more text';
  assert.equal(decide([yes(4, 5, '★★★★'), yes(4, null, '★★★★')], view).result, 'rating');
  assert.equal(decide([yes(4, 5, '★★★★'), yes(null, null, '')], view).result, 'split');
  assert.equal(decide([yes(4, 5, '★★★★'), yes(5, 5, '★★★★')], view).result, 'split');
  assert.equal(decide([yes(4, 5, 'four stars'), yes(4, 5, '4/5')], view).result, 'split');
  assert.equal(decide([yes(null, null, ''), yes(null, null, '')], view).result, 'none');
  assert.equal(decide([yes(4, 5, '★★★★'), null], view).result, 'failed', 'one model alone settles nothing');
  assert.equal(evidenceOnPage('', view), false);
});

test('replies: fenced JSON, "3 out of 5", grades, percentages, junk', () => {
  assert.deepEqual(parseReply('```json\n{"rating": "3 out of 5", "scale": 5, "evidence": "3 out of 5 stars"}\n```'), yes(3, 5, '3 out of 5 stars'));
  assert.equal(parseReply('{"rating":"b+","scale":null,"evidence":"B+"}').rating, 'B+');
  assert.equal(parseReply('{"rating":"80%","scale":100,"evidence":"80%"}').rating, 80);
  assert.equal(parseReply('{"rating":7,"scale":5,"evidence":"x"}'), null);
  assert.equal(parseReply('no idea'), null);
});

test('the scale counts only when the page shows it', () => {
  assert.equal(P.shownScale(4, '****', 'Topdog/Underdog **** (4 asterisks) an evening'), null, 'models answer 4/4 for a bare ****');
  assert.equal(P.shownScale(4, '3 stars out of 4', 'gets 3 stars out of 4.'), 4);
  assert.equal(P.shownScale(null, '★★★★☆', 'review ★★★★☆ (4 filled, 1 empty) by'), 5);
  assert.equal(P.shownScale(4, 'reviewRating 3.5', 'reviewRating 3.5 (best 4) of "Misery"'), 4);
});

test('an outlet that never prints above four is not taken for a five-star one (Third Coast Review)', () => {
  const stat = { read: 20, printed: 20, lastRead: 0, scales: { 5: 11 }, top: 4, iconValues: new Set() };
  assert.equal(P.outletScale(stat, null), null);
  assert.equal(P.outletScale({ ...stat, top: 5 }, null), 5);
  assert.equal(P.outletScale({ ...stat, scales: { 4: 9 } }, null), 4);
  assert.equal(P.outletScale(stat, 5), 5, 'the registry decides');
});

test('a row of only hollow stars does not show its scale (Theatre South East)', () => {
  assert.equal(P.shownScale(null, '☆☆☆☆', countRuns('Review ☆☆☆☆ end'), 4), null);
});

test('a photo counter or a date is not what a rating is out of (Daily Herald, The Royale)', () => {
  const view = 'Show Caption 1 of 10 Hugo Hentoff “The Royale” ― 3.5 stars Winning costs. 1 of 5';
  assert.equal(P.shownScale(10, '“The Royale” ― 3.5 stars', view, 3.5), null);
  assert.equal(P.shownScale(null, '“The Royale” ― 3.5 stars', view, 3.5), null);
  assert.equal(P.shownScale(null, '★★★★', 'Vaudeville Theatre 3/5/2026 ★★★★ (4 filled) until 09/10', 4), null);
  assert.equal(P.shownScale(null, '★★★', 'opened 3/4/2026 ★★★ (3 filled)', 3), null);
  assert.equal(P.shownScale(5, 'Rating: 4/5.', 'at is. Rating: 4/5.', 4), 5);
  assert.equal(P.shownScale(null, '3 of 5 stars', 'Rating 3 of 5 stars', 3), 5);
  assert.equal(P.shownScale(4, '**** ', '**** (4 asterisks) /4', 4), 4);
  assert.equal(P.shownScale(null, 'four stars out of five', 'We give it four stars out of five', 4), 5);
  const stat = { read: 24, printed: 24, lastRead: 0, scales: { 5: 1 }, top: 4, iconValues: new Set() };
  assert.deepEqual(P.storable({ rating: 4 }, stat), { hold: 'scale-unknown' }, 'one stray 3/5 does not make a paper that never goes above four a five-star one');
});

test('storing: outlet scale, four-star papers, icons that never vary, averages, unset widgets', () => {
  const stat = (o) => ({ read: 5, printed: 5, lastRead: 0, scales: {}, top: 0, iconValues: new Set(), ...o });
  assert.deepEqual(P.storable({ rating: 4 }, stat({ top: 5 })), { value: '4/5 stars', normalized: 80 });
  assert.deepEqual(P.storable({ rating: 3 }, stat({ scales: { 4: 6 } })), { value: '3/4 stars', normalized: 75 });
  assert.deepEqual(P.storable({ rating: 4 }, stat({ top: 4 })), { hold: 'scale-unknown' });
  assert.deepEqual(P.storable({ rating: 5 }, stat({ scales: { 100: 3 }, top: 5 })), { value: '5/5 stars', normalized: 100 }, 'JKs Theatre Scene: five drawn stars were read as 5/100');
  assert.deepEqual(P.storable({ rating: 4 }, stat({ scales: { 10: 3 }, top: 4 })), { hold: 'scale-unknown' }, "Bob's Theater Blog: **** was read as 4/10");
  assert.deepEqual(P.storable({ rating: 4 }, stat({ scales: { 4: 9 }, top: 5 })), { hold: 'scale-unknown' }, 'a 5 at a four-star outlet: the evidence conflicts');
  assert.deepEqual(P.storable({ rating: 4, iconsOnly: true }, stat({ top: 5, iconValues: new Set([4]) })), { hold: 'icons-never-vary' });
  assert.deepEqual(P.storable({ rating: 4.1, shownScale: 5 }, stat({})), { hold: 'looks-averaged' });
  assert.deepEqual(P.storable({ rating: 0, shownScale: 5 }, stat({})), { hold: 'zero' });
  assert.deepEqual(P.storable({ rating: 'C-' }, stat({})).value, 'C-');
  assert.deepEqual(P.storable({ rating: 80, shownScale: 100 }, stat({})), { value: '80%', normalized: 80 });
  assert.equal(P.iconsOnly('⟦svg class=icon-star⟧(×4)', null), true);
  assert.equal(P.iconsOnly('⟦img img=five-star.png⟧', null), false);
});

test('an outlet that prints ratings is read in full; a silent one is only sampled', () => {
  const now = Date.parse('2026-12-29');
  const file = { outletId: 'x', url: 'https://x.org/1' };
  const st = (o) => ({ read: 0, printed: 0, lastRead: 0, ...o });
  assert.equal(P.wantsRead(file, st({ read: 3 }), now), true);
  assert.equal(P.wantsRead(file, st({ read: 4, lastRead: now - 864e5 }), now), false);
  assert.equal(P.wantsRead(file, st({ read: 4, lastRead: now - 60 * 864e5 }), now), true, 'sampled again, so a new habit is noticed');
  assert.equal(P.wantsRead(file, st({ read: 400, printed: 1, lastRead: now }), now), true);
  const seen = { ...file, pageRatingCheck: { result: 'none', url: file.url, at: '2026-12-01' } };
  assert.equal(P.wantsRead(seen, st({ read: 9, printed: 9 }), now), false);
  assert.equal(P.wantsRead({ ...seen, url: 'https://x.org/2' }, st({ read: 9, printed: 9 }), now), true, 'a corrected link is read again');
});

test('the first pages read span an outlet\'s years, and a refusing site is left alone', () => {
  const files = Array.from({ length: 10 }, (_, i) => ({ o: 'leiter', n: i })).concat({ o: 'tiny', n: 0 });
  const order = P.sampleFirst(files, (f) => f.o);
  assert.deepEqual(order.slice(0, 5).map((f) => `${f.o}${f.n}`), ['leiter0', 'leiter3', 'leiter6', 'leiter9', 'tiny0']);
  assert.equal(order.length, files.length);
  assert.equal(new Set(order).size, files.length);
  assert.deepEqual(P.sampleFirst([], (f) => f.o), []);
  const again = P.sampleFirst(files, (f) => f.o, (f) => [0, 3, 6, 9].includes(f.n));
  assert.deepEqual(again.slice(0, 4).map((f) => f.n), [1, 4, 5, 8]);
  assert.equal(again.length, files.length);
  assert.equal(P.hostRefuses(P.REFUSALS - 1), false);
  assert.equal(P.hostRefuses(P.REFUSALS), true);
});

test('a stored percentage is held to within 5 points, not to a star band', () => {
  const { detectBandFromReviewFile } = require('../../scripts/lib/star-reliability.js');
  const { band } = detectBandFromReviewFile({ outletId: 'front-row-center', originalScore: '80%', originalScoreNormalized: 80, originalScoreSource: P.SOURCE });
  assert.deepEqual([band.floor, band.ceiling], [75, 85]);
});

test('a reading waits for its outlet, but not once the review points at another page', () => {
  const c = { result: 'unproven', url: 'https://x.org/1', rating: 3 };
  const files = [{ d: { url: 'https://x.org/1', pageRatingCheck: c } }, { d: { url: 'https://x.org/2', pageRatingCheck: c } }, { d: { url: 'https://x.org/3' } }];
  assert.deepEqual(P.waitingReads(files).map((w) => [w.f.d.url, w.check.result]), [['https://x.org/1', 'rating']]);
});

test('only a live review with a page and no rating is read', () => {
  const { isUnrated } = require('../../scripts/settle-page-ratings.js');
  const show = { id: 'hamlet-west-end-2025', title: 'Hamlet', category: 'west-end', openingDate: '2025-05-01', status: 'closed' };
  const d = { showId: show.id, outletId: 'a-youngish-perspective', outlet: 'A Youngish Perspective', criticName: 'A Critic', url: 'https://ayoungishperspective.co.uk/hamlet', publishDate: '2025-05-02', fullText: 'Hamlet at the theatre is a fine production. '.repeat(40) };
  assert.equal(isUnrated(d, show, 'x.json'), true);
  assert.equal(isUnrated({ ...d, originalScore: '3/5 stars' }, show, 'x.json'), false);
  assert.equal(isUnrated({ ...d, originalScoreCleared: true }, show, 'x.json'), false, 'a deliberate clear stands');
  assert.equal(isUnrated({ ...d, _locked: true }, show, 'x.json'), false, 'locked by hand');
  assert.equal(isUnrated({ ...d, wrongProduction: true }, show, 'x.json'), false);
  assert.equal(isUnrated({ ...d, outletId: 'london-theatre' }, show, 'x.json'), false, 'that site prints no critic rating');
});

test('the quote itself must show the rating', () => {
  const { evidenceShows } = require('../../scripts/lib/page-rating-vote.js');
  const b = { rating: 'B', scale: null, evidence: 'b' };
  assert.equal(decide([b, b], 'a brilliant evening at the theatre').result, 'split');
  assert.equal(decide([{ ...b, evidence: 'Grade: B' }, b], 'Grade: B').result, 'rating');
  for (const [r, e] of [[4, '★★★★'], [4, '4.0'], [4, '4 stars'], [3.5, '3.5'], [4, 'Four stars'], [5, 'Rating: ❤️❤️❤️❤️❤️'], [4, 'Rating: NNNN (out of 5)'], ['A-', 'A-'], [3, '⟦star⟧ (×3)']]) assert.equal(evidenceShows(r, e), true, `${r} ${e}`);
  for (const [r, e] of [[4, '4'], [4, 'a lovely evening'], ['B', 'b'], ['A', 'A-'], [3, '2 stars']]) assert.equal(evidenceShows(r, e), false, `${r} ${e}`);
});

test('four drawn marks are never read as out of five', () => {
  assert.equal(P.shownScale(null, '⟦star⟧ (×3)', '⟦star⟧ (×3) ⟦star-empty⟧'), null);
  assert.equal(P.shownScale(null, '⟦star⟧ (×3)', '⟦star⟧ (×3) ⟦star-empty⟧ (×2)'), 5);
  assert.equal(P.shownScale(null, '⟦star⟧ (×3)', '⟦star⟧ (×3) ⟦tag off-broadway⟧'), null);
  assert.deepEqual(P.storable({ rating: 3, shownScale: 5 }, undefined, 4), { hold: 'scale-unknown' });
});

test('a drawn half star followed by an empty one counts to five; the article "A" is not a grade (BRO-10182 review)', () => {
  const { evidenceShows } = require('../../scripts/lib/page-rating-vote.js');
  const shown = countRuns('Verdict ★★★½☆ go');
  assert.match(shown, /\(3\.5 filled, 1 empty\)/);
  assert.equal(P.shownScale(null, '★★★½☆', shown), 5);
  assert.equal(evidenceOnPage('A', 'A stunning revival.\nB'), false);
  assert.equal(evidenceOnPage('A', 'Grade: A'), true);
  assert.equal(evidenceShows('A', 'A stunning revival'), false);
  assert.equal(evidenceShows('A', 'Grade: A'), true);
});

test('the rating\'s own scale: halves, words, and dates or counters that match it (BRO-10182 review)', () => {
  for (const [r, text, want] of [[3.5, '3½/4 stars', 4], [3.5, 'Rating: 3 1/2 of 4', 4], [4, 'four of five', 5], [4, '4/5.0', 5], [3.5, '3.5/4', 4], [4, 'I give this show 4/5', 5], [1, 'one of fourteen', null], [1, 'one of tension', null]]) assert.equal(P.shownScale(null, text, text, r), want, text);
  for (const text of ['until 4/5 ★★★★', 'photo 4 of 5 ★★★★']) assert.equal(P.shownScale(null, '★★★★', text, 4), null, text);
  assert.equal(P.shownScale(null, '(0.5 filled, 4 empty)', '(0.5 filled, 4 empty)', 0.5), 5);
});

test('the text reader stores the scale a review prints, or its four-star outlet\'s (Toronto Star, Third Coast Review)', () => {
  const { extractScore } = require('../../scripts/lib/score-extractors.js');
  const read = (text, outlet) => extractScore('', text, outlet, 'X')?.originalScore;
  assert.equal(read('2.5 stars out of 4', 'some-blog'), '2.5/4');
  assert.equal(read('3/4 stars', 'some-blog'), '3/4');
  assert.equal(read('3 stars', 'some-blog'), '3/5');
  assert.equal(read('3 stars', 'third-coast-review'), '3/4');
  assert.equal(read('Three stars', 'toronto-star'), '3/4 stars');
  assert.equal(read('3.5 stars (out of 4)', 'some-blog'), '3.5/4');
  assert.equal(read('3 stars out of a possible 4', 'some-blog'), '3/4');
  for (const o of ['some-blog', 'amny']) assert.equal(read('★★★ (out of 4)', o), '3/4 stars', o);
  assert.match(read('⭐ 3.5/5 stars. A fine evening.', 'toronto-star'), /^3\.5\/5/);
  for (const t of ['3 stars. Performances until 12/5.', '3 stars. One out of five New Yorkers', '★★★ Runs through 4/5.']) assert.match(read(t, 'third-coast-review'), /^3\/4/, t);
  for (const t of ['3 stars out of 5', '3 stars of 5', '3 stars out of a possible 5', 'Rating: ★★★ of 5', '★★★☆☆', '★★★½☆', 'Three out of five stars', '3/5 stars']) assert.match(read(t, 'toronto-star'), /^3\/5/, `the page itself says five: ${t}`);
});

test('a half star in an image name is read as a half only where ratings are out of four (Third Coast Review)', () => {
  assert.equal(P.halfStarNames('⟦img=3-5-Star-Rating-1.png⟧', 4), '⟦img=3.5-Star-Rating-1.png⟧');
  assert.equal(P.halfStarNames('⟦img=4-Star-Rating.png⟧', 4), '⟦img=4-Star-Rating.png⟧');
  assert.equal(P.halfStarNames('⟦img=3-5-stars.png⟧', undefined), '⟦img=3-5-stars.png⟧');
});

test('one five among many does not make a four-star critic a five-star one (Let\'s Play Theatrical Review)', () => {
  const c = (rating) => ({ outletId: 'x', pageRatingCheck: { result: 'rating', rating, at: '2026-12-30' } });
  const many = Array.from({ length: 24 }, (_, i) => c(i % 2 ? 4 : 3));
  const old = { outletId: 'x', originalScore: '4/5 stars', originalScoreSource: 'text-pattern' };
  assert.equal(P.outletScale(P.outletStats([old, old, ...many, c(5)]).x, undefined), null, 'held, not assumed');
  assert.equal(P.outletScale(P.outletStats([old, old, ...many, c(5), c(4.5)]).x, undefined), 5);
});

test('"⭐⭐⭐ 1/2 STARS" is never one star (Always... Patsy Cline)', () => {
  const { extractScore } = require('../../scripts/lib/score-extractors.js');
  assert.equal(extractScore('', '⭐⭐⭐ 1/2 STARS Drury Lane', 'some-blog', 'X')?.originalScore, '3.5/5 stars');
  assert.equal(extractScore('', '⭐⭐⭐ 1/2 STARS Drury Lane', 'letsplaytheatricalreview', 'X')?.originalScore, '3.5/4 stars');
  assert.equal(extractScore('', `${'A fine evening. '.repeat(30)}⭐⭐⭐ 1/2 STARS Drury Lane`, 'some-blog', 'X'), null);
  assert.equal(extractScore('', '3/4 stars', 'some-blog', 'X')?.originalScore, '3/4');
  assert.equal(extractScore('', 'Two and 1/2 stars from some, but mine is 3/4 stars', 'some-blog', 'X')?.originalScore, '3/4');
  for (const t of ['⭐⭐⭐ 1/20/2026 Review', '⭐⭐⭐ 1/25 A fine night', '⭐⭐⭐ 1/2/2026']) assert.equal(extractScore('', t, 'some-blog', 'X')?.originalScore, '3/5 stars', t);
  for (const [t, want] of [['⭐⭐⭐⭐ Until 4/5/2026 at the Goodman', '4/4 stars'], [`${'A fine night. '.repeat(16)}⭐⭐⭐⭐ Rating: 3.5 out of 5. More`, '3.5/5 stars'], ['⭐⭐⭐⭐ out of five', '4/5 stars'], ['⭐ 3/5 stars', '3/5 stars']]) assert.equal(extractScore('', t, 'letsplaytheatricalreview', 'X')?.originalScore, want, t);
  const { findPublishedStarInText } = require('../../scripts/lib/published-star-capture.js');
  const saved = { outletId: 'letsplaytheatricalreview', showId: 'x-off-west-end-2026', url: 'https://example.com/x', fullText: `⭐⭐⭐ 1/2 STARS ${'A fine evening at the theatre. '.repeat(40)}` };
  assert.equal(findPublishedStarInText(saved, { show: { title: 'X' } })?.originalScore, '3.5/4 stars');
});

// BRO-10412: the page refuses a direct request, but the text we hold prints the rating.
const { storedTextView } = require('../../scripts/lib/page-rating-view.js');
const LIVES = `Culture The Lives of Others **** at The Adelphi Theatre Little London Whispers Nov 06, 2026. It started life as a movie. ${'Now the playwright has adapted it for the stage. '.repeat(6)}`;

test('a stored text that prints a rating gives the models a view; prose without one gives none', () => {
  assert.match(storedTextView(LIVES).view, /\*\*\*\* \(4 asterisks\)\s+at The Adelphi/);
  assert.equal(storedTextView(prose), null);
  assert.equal(storedTextView('**** too short'), null);
  const long = `${prose}${prose}${prose}${prose}${prose} Rating: 3/5`;
  assert.match(storedTextView(long).view, /middle of the review[\s\S]*Rating: 3\/5/);
});

test('a page that turned us away is asked again through its text, once', () => {
  const d = { url: 'https://a.test/x', textMark: 'aa', pageRatingCheck: { url: 'https://a.test/x', at: new Date().toISOString(), v: 1, result: 'nopage' } };
  const silent = { read: 9, printed: 0, lastRead: Date.now() };
  assert.equal(P.wantsRead(d, silent), true);
  assert.equal(P.wantsRead({ ...d, pageRatingCheck: { ...d.pageRatingCheck, text: 'aa' } }, silent), false);
  assert.equal(P.wantsRead({ ...d, pageRatingCheck: { ...d.pageRatingCheck, text: 'bb' } }, silent), true, 'a corrected text is asked again');
  assert.equal(P.wantsRead({ ...d, textMark: undefined }, silent), false);
  assert.equal(P.wantsRead({ url: d.url, textMark: 'aa' }, silent), true, 'a rating we already hold beats the sampling');
  assert.equal(P.textDue({ ...d, pageRatingCheck: { ...d.pageRatingCheck, result: 'none' } }), false, 'a page that was read has answered');
});

test('the text vote stores what the voters agree on, and remembers a text without a rating', async () => {
  const { voteOnText, textMark } = require('../../scripts/settle-page-ratings.js');
  const text = textMark(LIVES);
  const say = (r) => [1, 2].map((n) => ({ model: `m${n}`, ask: async () => JSON.stringify(r) }));
  const show = { id: 'x-off-west-end-2026', title: 'The Lives of Others' };
  const d = { outletId: 'littlelondonwhispers', criticName: 'Richard Barber', fullText: LIVES };
  assert.deepEqual(await voteOnText(d, show, say({ rating: 4, scale: null, evidence: '**** (4 asterisks)' })), { result: 'rating', rating: 4, evidence: '**** (4 asterisks)', text });
  assert.deepEqual(await voteOnText(d, show, say({ rating: null, scale: null, evidence: '' }), { closed: 'noview' }), { result: 'noview', text });
  const never = [1, 2].map((n) => ({ model: `m${n}`, ask: async () => assert.fail('the same text must not be paid for twice') }));
  assert.deepEqual(await voteOnText(d, show, never, { prev: { result: 'nopage', text } }), { result: 'nopage', text });
  assert.deepEqual(await voteOnText(d, show, never, { prev: { at: 'x', url: 'y', v: 1, result: 'unproven', hold: 'scale-unknown', rating: 4, text } }), { result: 'rating', rating: 4, text });
  assert.deepEqual(await voteOnText(d, { id: 'z-2026', title: 'Height of the Storm' }, never), { result: 'nopage', text }, 'a text about another show is not asked');
  assert.deepEqual(await voteOnText({ ...d, fullText: prose }, show, say({ rating: 4 })), { result: 'nopage' });
});

test('five copied star glyphs may be greyed on the page, so they wait until the outlet shows another count (The Upcoming)', () => {
  assert.equal(P.bareGlyphs('★ ★ ★ ★ ★', null), true);
  assert.equal(P.bareGlyphs('★★★★★ (5 filled)', null), true, 'our own count is not a printed number');
  assert.equal(P.bareGlyphs('★★★☆☆', 5), false);
  assert.equal(P.bareGlyphs('**** (4 asterisks)', null), false);
  const check = { result: 'rating', rating: 5, iconsOnly: true, text: 'aa' };
  const stat = P.outletStats([{ outletId: 'theupcoming', pageRatingCheck: check }]).theupcoming;
  assert.deepEqual(P.storable(check, stat, 5), { hold: 'icons-never-vary' });
  const pages = [3, 5].map((rating) => ({ outletId: 'theupcoming', pageRatingCheck: { result: 'rating', rating, iconsOnly: true } }));
  assert.deepEqual(P.storable(check, P.outletStats(pages).theupcoming, 5), { hold: 'icons-never-vary' }, 'icons that vary on pages do not vouch for copied text');
});
