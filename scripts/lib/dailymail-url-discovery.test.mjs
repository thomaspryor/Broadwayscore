import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const L = require('./dailymail-url-discovery.js');

// Shapes copied from real DM pages found in BRO-716.
const REVIEW = 'Not all shaggy dog stories feature a shaggy dog. But one that does is Jerome K. Jerome\'s comic Victorian travelogue, Three Men In A Boat. In this staging the dog is a puppet and the river is a painted cloth that the actors ripple by hand while the three heroes bicker over tins of pineapple.';
const BUNDLED = [
  'Verdict: Brassy and caustic',
  'Rating: Four stars out of five',
  'A lead review of a different eighties play, its whole first paragraph about something else entirely.',
  'More of the lead review, still nothing to do with boats or dogs or rivers at all.',
  'And a closing line for the lead review that also mentions nothing relevant.',
  'Three Men In A Boat (Rose Theatre, Kingston, London until October 10)',
  'Rating: Three stars out of five',
  'Not all shaggy dog stories feature a shaggy dog. But one that does is Jerome K. Jerome&#39;s comic Victorian travelogue, Three Men In A Boat.',
  'In this staging the dog is a puppet and the river is a painted cloth that the actors ripple by hand while the three heroes bicker over tins of pineapple.',
];

test('matchReview finds the review mid-page and reports its paragraph span', () => {
  const m = L.matchReview(REVIEW, BUNDLED);
  assert.ok(m.overlap >= 0.85, `overlap ${m.overlap}`);
  assert.equal(m.firstMatch, 7);
  assert.equal(m.lastMatch, 8);
});

test('an unrelated page does not match', () => {
  const m = L.matchReview(REVIEW, ['Kylie steps out in a sequinned gown at the premiere of her new film in Mayfair on Tuesday night.']);
  assert.equal(m.overlap, 0);
  assert.equal(m.firstMatch, -1);
});

test('a bundled review takes its OWN section rating, not the lead show\'s', () => {
  const m = L.matchReview(REVIEW, BUNDLED);
  const r = L.parseSectionRating(BUNDLED, m.firstMatch);
  assert.equal(r.stars, 3);
  assert.equal(L.classifyPlacement(BUNDLED, m.firstMatch, 'PATRICK MARMION: Brassy Eighties romp still has a caustic edge', 'Three Men in a Boat'), 'secondary');
  assert.equal(L.shouldWriteUrl({ overlap: m.overlap, placement: 'secondary', sectionRating: r }), true);
});

test('a bundled review with no parseable rating is not written (page stars belong to the lead)', () => {
  // Old /home/event/ format: "Title / Venue Until ..." heading, stars only as images.
  const paras = ['God of Carnage lead text one.', 'Lead two.', 'Lead three.', 'Lead four.', 'Lead five.', 'Les Misérables', 'Sondheim Theatre, London Until October 17, 2hrs 50mins', ...BUNDLED.slice(7)];
  const m = L.matchReview(REVIEW, paras);
  assert.equal(L.parseSectionRating(paras, m.firstMatch), null);
  const placement = L.classifyPlacement(paras, m.firstMatch, 'God Of Carnage review: Elizabeth McGovern stars', 'Les Misérables');
  assert.equal(placement, 'secondary');
  assert.equal(L.shouldWriteUrl({ overlap: m.overlap, placement, sectionRating: null }), false);
});

test('a page titled with the show is the lead even when verdicts for other shows are listed first', () => {
  // The Mousetrap page opens with every show's verdict, then the Mousetrap body.
  const paras = ['The Mousetrap (St Martin\'s, London )', 'Verdict: Creaky but kind of fun', 'Love Letters (Theatre Royal, Haymarket)', 'Verdict: Touching romance', 'April in Paris (touring)', 'Verdict: Good Godber', 'Body.'];
  assert.equal(L.classifyPlacement(paras, 6, 'The stage is set (at last!) for murder most cheesy: PATRICK MARMION reviews The Mousetrap', 'The Mousetrap'), 'lead');
});

test('parseRatingLine reads every DM rating style and ignores body sentences', () => {
  assert.equal(L.parseRatingLine('Rating: Four out of five stars'), 4);
  assert.equal(L.parseRatingLine('Star rating: 3/5'), 3);
  assert.equal(L.parseRatingLine('Rating: Three stars out of five'), 3);
  assert.equal(L.parseRatingLine('Rating: Three stars'), 3);
  assert.equal(L.parseRatingLine('FOUR STARS'), 4);
  assert.equal(L.parseRatingLine('Rating: ****'), 4);
  assert.equal(L.parseRatingLine('Verdict: Retro riot'), null);
  assert.equal(L.parseRatingLine('It is a show I would give five stars out of five to if I could, and frankly I think everybody in the audience felt the same way.'), null);
});

test('parseDayArchive + isCandidatePath keep theatre reviews and drop wires/film', () => {
  const html = '<a href="/tvshowbiz/article-16051459/GEORGINA-BROWN-Roger-Allam-cuckold-comedy-class.html">x</a><a href="/wires/pa/article-1/Theatre-review.html">y</a><a href="/tvshowbiz/article-2/BRIAN-VINER-reviews-film.html">z</a><a href="/tvshowbiz/article-16051459/GEORGINA-BROWN-Roger-Allam-cuckold-comedy-class.html">dup</a>';
  const links = L.parseDayArchive(html);
  assert.equal(links.length, 3);
  assert.deepEqual(links.filter(L.isCandidatePath), ['/tvshowbiz/article-16051459/GEORGINA-BROWN-Roger-Allam-cuckold-comedy-class.html']);
});

test('one stock phrase shared with the lead review does not move firstMatch to the top (review finding)', () => {
  const paras = ['Rating: Five stars', 'It is one of the best of the year, a lead review about a wholly different play with nothing in common.', ...BUNDLED.slice(2)];
  const m = L.matchReview(REVIEW + ' Truly one of the best of the', paras);
  assert.equal(m.firstMatch, 7);
  assert.equal(L.parseSectionRating(paras, m.firstMatch).stars, 3);
});

test('the rating lookback stops at the previous review\'s body (review finding)', () => {
  const paras = ['Rating: Four stars', 'Body of review B, long enough to be a real paragraph of criticism and clearly not a heading line at all.', 'Les Misérables / Sondheim Theatre', ...BUNDLED.slice(7)];
  const m = L.matchReview(REVIEW, paras);
  assert.equal(m.firstMatch, 3);
  assert.equal(L.parseSectionRating(paras, m.firstMatch), null);
});

test('normWords folds diacritics instead of shredding the word', () => {
  assert.deepEqual(L.normWords('Les Misérables'), ['les', 'miserables']);
});

// BRO-7869: real urls. Globe 2026 Tempest text (TR print date 2026-01-30) carried the
// Drury Lane Tempest page (published 2024-12-20); American Psycho ran 2026-02-02.
const DRURY_LANE = 'https://www.dailymail.co.uk/tvshowbiz/article-14212015/PATRICK-MARMION-reviews-Tempest-Sigourney-Weaver.html';
const AMERICAN_PSYCHO = 'https://www.dailymail.com/tvshowbiz/article-15518223/PATRICK-MARMIONs-night-review-American-Psycho.html';

test('a DM url whose article id predates the print date by over a year is proven wrong (BRO-7869)', () => {
  const p = L.dailyMailUrlPredatesReview(DRURY_LANE, '2026-01-30');
  assert.ok(p, 'Drury Lane 2024 url on a 2026 review must be proven wrong');
  assert.equal(p.articleId, 14212015);
  assert.equal(p.anchorDate, '2025-01-01');
  assert.ok(p.gapDays > L.URL_PREDATES_REVIEW_DAYS);
});

test('a DM url from the review\'s own time, or the right review on its own date, is not flagged', () => {
  assert.equal(L.dailyMailUrlPredatesReview(AMERICAN_PSYCHO, '2026-01-30'), null);
  assert.equal(L.dailyMailUrlPredatesReview(DRURY_LANE, '2024-12-20'), null);
  // An id newer than every anchor gives no proof either way.
  assert.equal(L.dailyMailUrlPredatesReview('https://www.dailymail.co.uk/tvshowbiz/article-16300000/x.html', '2026-11-01'), null);
});

test('non-DM hosts, id-less paths and missing dates give no proof', () => {
  assert.equal(L.dailyMailUrlPredatesReview('https://www.theguardian.com/stage/article-14212015/x.html', '2026-01-30'), null);
  assert.equal(L.dailyMailUrlPredatesReview('https://www.dailymail.co.uk/tvshowbiz/index.html', '2026-01-30'), null);
  assert.equal(L.dailyMailUrlPredatesReview(DRURY_LANE, null), null);
  assert.equal(L.dailyMailUrlPredatesReview('not a url', '2026-01-30'), null);
});

test('DM id anchors are strictly increasing in date and id', () => {
  for (let i = 1; i < L.DM_ID_ANCHORS.length; i++) {
    assert.ok(L.DM_ID_ANCHORS[i][0] > L.DM_ID_ANCHORS[i - 1][0]);
    assert.ok(L.DM_ID_ANCHORS[i][1] > L.DM_ID_ANCHORS[i - 1][1]);
  }
});

test('review-field-edit accepts the url clear on the TR print row only (BRO-7869)', () => {
  const { applyReviewFieldEdit } = require('./review-field-edit.js');
  const stamp = { fixId: 'bro-7869', at: '2026-11-20T00:00:00.000Z' };
  const base = { showId: 'the-tempest-globe-off-west-end-2026', outletId: 'daily-mail', criticName: 'Patrick Marmion', url: DRURY_LANE, publishDate: '2026-01-30' };
  const action = { file: 'the-tempest-globe-off-west-end-2026/daily-mail--patrick-marmion.json', field: 'url', oldValue: DRURY_LANE, newValue: '' };
  const tr = applyReviewFieldEdit({ ...base, source: 'theatre-record', theatreRecordUrl: 'https://www.theatrerecord.com/archive/2026/1/37280-the-tempest' }, action, stamp, {});
  assert.equal(tr.ok, true, tr.reason);
  assert.equal(tr.record.url, '');
  const web = applyReviewFieldEdit({ ...base, source: 'outlet-serp-discovery' }, action, stamp, {});
  assert.equal(web.ok, false, 'a non-print row\'s date may come from the url, so no proof');
  const sameTime = applyReviewFieldEdit({ ...base, source: 'theatre-record', url: AMERICAN_PSYCHO }, { ...action, oldValue: AMERICAN_PSYCHO }, stamp, {});
  assert.equal(sameTime.ok, false);
});

// BRO-9516: show identity from the review's own heading, not the pun headline.
// Page shapes mirror real DM reviews (Aug-Nov 2026); body text is placeholder.
const page = ({ title, paras = [], subhead = '' }) => `<html><head><title>${title} | Daily Mail Online</title></head><body>`
  + (subhead ? `<h2 class="mol-para-with-font mol-style-subhead">${subhead}</h2>` : '')
  + paras.map(p => `<p class="mol-para-with-font">${p}</p>`).join('') + '</body></html>';
const BODY = 'A long placeholder body paragraph that talks about the acting and the staging at some length, as a review would.';

test('dailyMailReviewNamesShow: heading "Title (Venue)" names the show though the headline does not', () => {
  const html = page({ title: 'first night review by PATRICK MARMION: Keira Knightley is a beautiful enigma', paras: ['The Lives of Others (Adelphi Theatre, London)', BODY] });
  assert.equal(L.dailyMailReviewNamesShow(html, 'The Lives of Others').ok, true);
  assert.equal(L.dailyMailReviewNamesShow(html, 'The Cherry Orchard').ok, false);
});

test('dailyMailReviewNamesShow: bare heading + rating line, and short heading for a subtitled show', () => {
  const html = page({ title: 'PATRICK MARMION: Michelle Dockery commands the stage', paras: ['Bloodsport', 'Rating: Four stars', BODY] });
  assert.equal(L.dailyMailReviewNamesShow(html, 'BLOODSPORT: After Helen of Troy').ok, true);
  const venueLine = page({ title: 'Kristin misses the mark: PATRICK MARMION', paras: ['The Cherry Orchard', 'Harold Pinter Theatre, London', 'Rating: Two stars', BODY] });
  assert.equal(L.dailyMailReviewNamesShow(venueLine, 'The Cherry Orchard').ok, true);
});

test('dailyMailReviewNamesShow: "Title at Venue" subhead, and page-title fallback', () => {
  const sub = page({ title: 'GEORGINA BROWN reviews the first night', subhead: 'Game of Thrones: The Mad King at Royal Shakespeare Theatre, Stratford-upon-Avon', paras: ['Rating: Four out of five stars', BODY] });
  assert.equal(L.dailyMailReviewNamesShow(sub, 'Game of Thrones: The Mad King').ok, true);
  const byTitle = page({ title: 'PATRICK MARMION reviews Man To Man at the Royal Court Theatre', paras: ['Rating: Four out of five stars', BODY] });
  assert.equal(L.dailyMailReviewNamesShow(byTitle, 'Man to Man').ok, true);
  assert.equal(L.dailyMailReviewNamesShow(byTitle, 'Man of La Mancha').ok, false);
});

test('dailyMailReviewNamesShow: a title with no distinctive word never matches (ha ha ha misfile)', () => {
  const html = page({ title: 'The Lives of Others first night review by PATRICK MARMION', paras: ['The Lives of Others (Adelphi Theatre, London)', BODY] });
  assert.equal(L.dailyMailReviewNamesShow(html, 'ha ha ha ha ha ha ha').ok, false);
});

test('isDailyMailCriticReviewUrl: critic byline slugs in, red-carpet and politics sketches out', () => {
  assert.equal(L.isDailyMailCriticReviewUrl('https://www.dailymail.co.uk/tvshowbiz/article-16257405/review-PATRICK-MARMION-Keira-Knightley-Stasi-surveillance.html'), true);
  assert.equal(L.isDailyMailCriticReviewUrl('https://www.dailymail.co.uk/tvshowbiz/article-16040425/GEORGINA-BROWN-reviews-Game-Thrones-Mad-King.html'), true);
  assert.equal(L.isDailyMailCriticReviewUrl('https://www.dailymail.com/tvshowbiz/article-16279383/Ellie-Bamber-hits-red-carpet-Ebenezer-Christmas-Carol-premiere-London.html'), false);
  assert.equal(L.isDailyMailCriticReviewUrl('https://www.dailymail.co.uk/news/article-16303593/QUENTIN-LETTS-Burnham-testy-Kemis-taunts.html'), false);
});

test('dailyMailReviewNamesShow: a heading naming another show vetoes a headline that names this one', () => {
  const html = page({ title: 'PATRICK MARMION: a fine company of actors in a purring revival', paras: ['Cats (London Palladium)', BODY] });
  assert.equal(L.dailyMailReviewNamesShow(html, 'Company').ok, false);
  assert.equal(L.dailyMailReviewNamesShow(html, 'Cats').ok, true);
});

test('dailyMailDateFitsOpening: press-night window, other productions out, unknown dates pass', () => {
  assert.equal(L.dailyMailDateFitsOpening('2026-11-02T01:29:57+0000', '2026-10-29'), true);
  assert.equal(L.dailyMailDateFitsOpening('2026-11-02', '2024-04-21'), false); // same title, earlier production
  assert.equal(L.dailyMailDateFitsOpening('2026-08-01', '2026-11-20'), false);
  assert.equal(L.dailyMailDateFitsOpening(null, '2026-10-29'), true);
  assert.equal(L.dailyMailDateFitsOpening('2026-11-02', null), true);
});

test('dailyMailReviewFitsShow: same-title productions are told apart by date window and London venue', () => {
  const html = page({ title: 'Kristin misses the mark: PATRICK MARMION', paras: ['The Cherry Orchard', 'Harold Pinter Theatre, London', 'Rating: Two stars', BODY] })
    .replace('</head>', '<script>{"datePublished":"2026-10-14T22:00:00+0100"}</script></head>');
  const v = L.dailyMailReviewNamesShow(html, 'The Cherry Orchard');
  assert.equal(v.ok, true);
  assert.equal(v.placeLine, 'Harold Pinter Theatre, London');
  const we = { id: 'the-cherry-orchard-west-end-2026', market: 'west-end', openingDate: '2026-10-13', status: 'open' };
  const rsc = { id: 'the-cherry-orchard-royal-shakespeare-regional-2026', market: 'regional', openingDate: '2026-07-22', status: 'closed' };
  const ended = { id: 'the-cherry-orchard-riverside-studios-off-west-end-2026', market: 'west-end', openingDate: '2026-09-08', closingDate: '2026-09-12', status: 'closed' };
  assert.equal(L.dailyMailReviewFitsShow(v, we), true);
  assert.equal(L.dailyMailReviewFitsShow(v, rsc), false); // London venue, regional show
  assert.equal(L.dailyMailReviewFitsShow(v, ended), false); // run closed a month earlier
});

test('dailyMailReviewNamesShow: Verdict/By lines are not headings; venue never carries the title', () => {
  const verdictFirst = page({ title: 'PATRICK MARMION reviews', paras: ['Verdict: Brassy and caustic', 'Rating: Four stars', BODY] });
  assert.equal(L.dailyMailReviewHeading(L.extractArticle(verdictFirst).paras), null);
  const byFirst = page({ title: 'x', paras: ['By PATRICK MARMION', 'London Assurance', 'Rating: Four stars', BODY] });
  const v = L.dailyMailReviewNamesShow(byFirst, 'London Assurance');
  assert.equal(v.ok, true);
  assert.equal(v.heading, 'London Assurance');
  assert.equal(L.dailyMailReviewFitsShow(v, { id: 'london-assurance-regional-2026', market: 'regional', openingDate: '2026-01-01' }), true);
  const sub = page({ title: 'GEORGINA BROWN reviews', subhead: 'Some pull quote with no venue', paras: ['Rating: Four out of five stars', BODY] })
    .replace('<h2', '<h2 class="mol-style-subhead">Man To Man - Royal Court Theatre, London</h2><h2');
  const w = L.dailyMailReviewNamesShow(sub, 'Man to Man');
  assert.equal(w.ok, true);
  assert.equal(w.placeLine, 'Royal Court Theatre, London');
});
