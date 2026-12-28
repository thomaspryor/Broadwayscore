// BRO-10128: a 2-to-1 junk-page vote is settled by the record's own link, date and byline, and every vote is told a
// renamed venue's old names. Shapes are taken from the 32 real splits of 2026-12-28; no review text is stored here.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = path.join(import.meta.dirname, '..', '..');
const bw = (id, title, openingDate, over = {}) => ({ id, title, openingDate, category: 'broadway', venue: 'Winter Garden Theatre', status: 'closed', ...over });
const fixtureShow = bw('test-play-2001', 'Test Play', '2001-03-15', { closingDate: '2001-06-01', venue: 'Todd Haimes Theatre' });
process.on('exit', require('../../scripts/lib/shows-json-fixture.js').useShowsFixture([fixtureShow]));
const { isTwoToOne, splitEvidence, NEXT_ENTRY_RE } = require('../../scripts/lib/junk-page-split-evidence.js');
const J = require('../../scripts/lib/junk-page-settlement.js');
const { collectCandidates, wayOut, decideVote } = require('../../scripts/settle-junk-page-reviews.js');

const QUOTE = 'A bright and generous evening, staged with care, in which the leading lady has never been funnier.';
const NYT = 'http://theater.nytimes.com/mem/theater/treview.html';
const judge = (show, url, { critic = 'Ben Brantley', publishDate = null, siblings = [], quote = QUOTE, ...ctx } = {}) =>
  splitEvidence({ url, criticName: critic, publishDate }, show, { quotes: [quote], siblings, criticShows: 5, ...ctx });

test('only two "review" answers and one dissent are settled this way', () => {
  assert.equal(isTwoToOne({ review: 2, other_production: 1 }), true);
  assert.equal(isTwoToOne({ review: 2, not_review: 1 }), true);
  for (const v of [{ review: 2, none: 1 }, { review: 2 }, { review: 3 }, { review: 1, not_review: 2 }, { review: 1, not_review: 1, other_production: 1 }, null]) assert.equal(isTwoToOne(v), false);
});

test('real reviews in the split list are backed by their own record', () => {
  const ok = (...a) => { const r = judge(...a); assert.equal(r.ok, true, `${a[1]}: ${r.why}`); };
  ok(bw('42nd-street-2001', '42nd Street', '2001-05-02'), `${NYT}?_r=1&tols_title=42ND%20STREET%20(PLAY)&byline=By%20BEN%20BRANTLEY&pdate=20010503&id=1`, { publishDate: 'May 3, 2001' });
  ok(bw('design-for-living-2001', 'Design for Living', '2001-03-15'), `${NYT}?_r=1&res=9804&oref=slogin`, { publishDate: 'March 16, 2001', siblings: [bw('design-for-living-1984', 'Design for Living', '1984-06-20')] });
  ok(bw('the-man-who-had-all-the-luck-2002', 'The Man Who Had All the Luck', '2002-05-01'), `${NYT}?res=9c06`, { critic: 'Bruce Weber', publishDate: 'May 2, 2002' });
  ok(bw('leap-of-faith-2012', 'Leap of Faith', '2012-04-26'), 'https://www.thefastertimes.com/newyorktheater/2012/04/26/leap-of-faith-review/', { critic: 'Jonathan Mandell' });
  ok(bw('yellow-face-2024', 'Yellow Face', '2024-10-01'), 'https://www.broadwaynews.com/the-broadway-review-yellow-face-is-the-only-valid-reason/', { critic: 'Brittani Samuel', publishDate: 'October 2, 2024' });
  // No date anywhere: the link names the market, and the only other productions are elsewhere.
  ok(bw('wolf-hall-2015', 'Wolf Hall Parts One & Two', '2015-04-09'), 'https://www.benningtonbanner.com/newsyoucanuse/ci_1/review-clever-cool-wolf-hall-broadway-is-addictive',
    { critic: 'Mark Kennedy', siblings: [bw('wolf-hall-west-end-2014', 'Wolf Hall', '2014-05-17', { category: 'west-end' })] });
  ok(bw('matilda-west-end', 'Matilda The Musical', '2011-11-24', { category: 'west-end' }), 'http://www.whatsonstage.com/reviews/theatre/london/E88/Matilda.html',
    { critic: 'Michael Coveney', siblings: [bw('matilda-the-musical-2013', 'Matilda The Musical', '2013-04-11')] });
});

test('interviews, ticket pages, lists and reviews of another production stay hidden', () => {
  const no = (why, ...a) => { const r = judge(...a); assert.equal(r.ok, false, a[1]); assert.match(r.why, why, a[1]); };
  const link = /not a review of this show/;
  no(link, bw('fiddler-2015', 'Fiddler on the Roof', '2015-12-20'), 'https://www.broadway.com/buzz/183264/fiddler-on-the-roofs-star-on-shower-songs/', { publishDate: 'December 22nd, 2015' });
  no(link, bw('suffs-2024', 'Suffs', '2024-04-18'), 'https://deadline.com/feature/broadway-show-reviews-spring-2024-1235866317/');
  no(link, bw('jcs-2026', 'Jesus Christ Superstar', '2026-07-07', { category: 'west-end' }), 'https://www.telegraph.co.uk/theatre/tickets/london/jesus-christ-superstar/', { publishDate: '2026-07-08' });
  no(link, bw('heisenberg-2016', 'Heisenberg', '2016-10-13'), 'https://www.huffpost.com/entry/a-life-in-parts-by-bryan_b_12060036', { publishDate: '2016-10-17' });
  no(link, bw('phantom-1988', 'The Phantom of the Opera', '1988-01-26'), 'https://www.theatermania.com/news/the-phantom-of-the-opera-celebrates-29-years-on-broadway_79839/');
  no(link, bw('beetlejuice-2022', 'Beetlejuice', '2022-04-08'), 'https://www.timeout.com/newyork/news/broadways-beetlejuice-comes-back-from-the-dead-050522', { publishDate: '2022-05-05' });
  // Both were filed as real; the articles date from the earlier run (Vineyard 2016, Royal Court 2024).
  no(/another production fits/, bw('indecent-2017', 'Indecent', '2017-04-18'), 'http://chippewa.com/entertainment/review-vogel-s-indecent-adds-humor/article_286.html',
    { siblings: [bw('indecent-off-broadway-2016', 'Indecent', '2016-05-17', { category: 'off-broadway' })] });
  no(/another production fits/, bw('giant-west-end-2025', 'Giant', '2025-04-30', { category: 'west-end' }), 'https://inews.co.uk/culture/arts/giant-review-john-lithgow-play-3298295',
    { siblings: [bw('giant-royal-court', 'Giant', '2024-09-25', { category: 'off-west-end' })] });
});

test('each part of the evidence is needed', () => {
  const show = bw('test-show-2015', 'Test Show', '2015-03-01');
  const url = 'https://example.com/2015/03/02/test-show-review/';
  assert.equal(judge(show, url).ok, true);
  const why = (over, u = url) => judge(show, u, over).why;
  assert.match(why({ critic: 'Unknown' }), /no named critic/);
  assert.match(why({ criticShows: 1 }), /not known at this outlet/);
  assert.match(why({ outletCounted: true }), /already has a counted review/);
  assert.match(why({ quote: '"tests the limits of creativity"\n\nRead more' }), /too short/);
  assert.match(why({ publishDate: '2019-01-01' }), /press window/);
  assert.match(why({ siblings: [bw('x', 'Test Show', '2015-03-02')] }), /nearer to the date/);
  assert.match(why({}, 'https://example.com/2015/03/02/test-show-review-roundup/'), /not a review/);
  assert.match(why({}, `${NYT}?res=1`), /no date/);
  assert.match(why({}, `${NYT}?byline=By%20BRUCE%20WEBER&pdate=20150302`), /another critic/);
  assert.match(NEXT_ENTRY_RE.exec('A fine night out. Big Hall - Tampa, FL Dana Smith-Jones, BroadwayWorld: Vocally strong') ? 'hit' : '', /hit/);
  assert.equal(NEXT_ENTRY_RE.test(QUOTE), false);
});

test('a renamed venue\'s old names are in every vote, for the show and for its other productions', () => {
  const { buildDisputePrompt } = require('../../scripts/lib/coverage-hole-settlement.js');
  const d = { dtliExcerpt: QUOTE, fullText: 'x' };
  const old = bw('test-play-1990', 'Test Play', '1990-01-01', { venue: 'Bernard B. Jacobs Theatre' });
  for (const p of [J.buildQuotePrompt(fixtureShow, d, { siblings: [old] }), buildDisputePrompt(fixtureShow, d, { siblings: [old] })]) {
    assert.match(p, /American Airlines Theatre/);
    assert.match(p, /Royale Theatre/);
  }
});

// None reads a review: one compares two current listings, one researches money, one writes a post.
const NOT_ABOUT_A_REVIEW = new Set(['scripts/lib/transfer-vote.js', 'scripts/batch-commercial-research.js', 'scripts/lib/reddit-opening-post.js']);
test('class guard: no script asks a model whose review this is with the bare venue name', () => {
  const bare = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules') continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (!NOT_ABOUT_A_REVIEW.has(path.relative(root, p)) && /\.(js|mjs|ts)$/.test(e.name) && !/\.test\./.test(e.name)) {
        // "Venue: ${show.venue || 'unknown'}" is the shape of a facts list in a prompt; a log line has no fallback text.
        // "is this review of the production at ${show.venue}" is the question itself.
        const facts = /venue: \$\{[^}()]*\.venue \|\| ['"]\(?unknown/i;
        const question = /(?=.*\b(?:reviews?|isCorrectProduction)\b)(?=.*\b(?:this|it) \b).*\bat (?:\$\{|['"`] \+ )[^}()]*\.venue\b/i;
        for (const line of fs.readFileSync(p, 'utf8').split('\n')) if ((facts.test(line) || question.test(line)) && !/console\./.test(line)) bare.push(`${path.relative(root, p)}: ${line.trim().slice(0, 80)}`);
      }
    }
  };
  walk(path.join(root, 'scripts'));
  assert.deepEqual(bare, [], 'use buildVenueContext (scripts/lib/venue-aliases.js)');
});

test('stored votes: one cast without the venue\'s old names is cast again if the record backs it, a backed split comes out, the rest stay settled', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'junk-split-'));
  const junk = 'Local weather and traffic for the weekend, with the latest scores from the league. '.repeat(12);
  const plain = bw('other-play-2001', 'Other Play', '2001-03-15'); // Winter Garden: never renamed in this record
  const review = (show, votes, over = {}) => J.stampVerdict({
    showId: show.id, outletId: 'nytimes', outlet: 'The New York Times', criticName: 'Ben Brantley', publishDate: 'March 16, 2001', url: `${NYT}?res=1`,
    sources: ['dtli'], dtliUrl: 'https://didtheylikeit.com/x/', dtliExcerpt: QUOTE, fullText: junk + show.id, isNonReview: true, contentTier: 'invalid', ...over,
  }, { decision: 'stands', votes });
  const put = (id, d) => { fs.mkdirSync(path.join(dir, id), { recursive: true }); fs.writeFileSync(path.join(dir, id, 'nytimes--ben-brantley.json'), JSON.stringify(d)); };
  const shows = [fixtureShow, plain, bw('a-2002', 'Alpha', '2002-01-01'), bw('b-2002', 'Beta', '2002-01-01')];
  const rows = () => collectCandidates({ shows, reviewDir: dir }).rows.map((r) => r.show.id).sort();
  try {
    for (const id of ['a-2002', 'b-2002']) put(id, { showId: id, outletId: 'nytimes', criticName: 'Ben Brantley' });
    const before = review(fixtureShow, { other_production: 2, review: 1 });
    delete before[J.STAMP].prompt;
    put(fixtureShow.id, before);
    put(plain.id, review(plain, { review: 2, other_production: 1 }));
    assert.deepEqual(rows(), [plain.id, fixtureShow.id].sort());
    // The record does not back it (no critic, or dated years off): asking again on the quote alone is how a review of
    // another run gets in.
    for (const bad of [{ criticName: 'Unknown' }, { publishDate: 'March 16, 2016' }]) {
      const d = review(fixtureShow, { other_production: 2, review: 1 }, bad);
      delete d[J.STAMP].prompt;
      put(fixtureShow.id, d);
      assert.deepEqual(rows(), [plain.id]);
    }
    put(fixtureShow.id, review(fixtureShow, { other_production: 2, review: 1 })); // asked with the names: final
    put(plain.id, review(plain, { review: 2, other_production: 1 }, { criticName: 'Unknown' }));
    assert.deepEqual(rows(), []);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('what a stored answer allows is asked of the record as it stands', () => {
  const show = bw('p-2001', 'Plain', '2001-03-15');
  const base = { showId: show.id, outletId: 'nytimes', sources: ['dtli'], dtliUrl: 'https://didtheylikeit.com/x/', dtliExcerpt: QUOTE, fullText: 'x' };
  const yes = () => ({ ok: true, why: 'w' });
  const no = () => ({ ok: false, why: 'w' });
  const never = () => { throw new Error('not asked'); };
  const kept = (votes) => J.stampVerdict(base, { decision: 'stands', votes });
  const freed = (votes) => J.setJunkPageAside(base, { rule: 'nonReview', votes });
  assert.equal(wayOut(base, show, never).how, 'vote');
  assert.equal(wayOut(kept({ not_review: 3 }), show, never), null, 'a file changed to a unanimous no is not released off an old list');
  assert.equal(wayOut(kept({ review: 2, not_review: 1 }), show, yes).how, 'split');
  assert.equal(wayOut(kept({ review: 2, not_review: 1 }), show, no), null);
  assert.equal(wayOut(freed({ review: 3 }), show, never).how, 'replay');
  assert.equal(wayOut(freed({ review: 2, not_review: 1 }), show, no), null, 'a split release is not repeated once the record stops backing it');
  const cast = (...v) => v.map((verdict, i) => ({ model: `m${i}`, verdict }));
  assert.equal(decideVote(cast('review', 'review', 'not_review'), { review: 2, not_review: 1 }, yes).decision, 'release');
  assert.equal(decideVote(cast('review', 'review', 'not_review'), { review: 2, not_review: 1 }, no).decision, 'stands');
  assert.equal(decideVote(cast('review', 'not_review', 'not_review'), { review: 1, not_review: 2 }, never).decision, 'stands');
  const failed = J.stampVerdict(kept({ not_review: 2, review: 1 }), { decision: 'failed', votes: {} });
  assert.equal(failed[J.STAMP].verdict, 'kept-hidden', 'a second vote without a quorum does not reopen the question');
  assert.equal(failed[J.STAMP].failures, 1);
});

test('a link to a tour, another market or another title, and a date that is not the morning after for an untitled link', () => {
  const s = bw('p-2001', 'The Plain Hour', '2001-03-15');
  assert.equal(judge(s, 'https://paper.example/reviews/the-plain-hour-tour-review').ok, false);
  assert.equal(judge(s, 'https://paper.example/reviews/london/the-plain-hour-review', { publishDate: 'March 16, 2001' }).ok, false);
  assert.equal(judge(s, 'https://paper.example/reviews/the-plain-hour-review', { publishDate: 'March 16, 2001' }).ok, true);
  assert.equal(judge(s, `${NYT}?tols_title=PLAIN%20HOUR,%20THE%20(PLAY)&pdate=20010316`).ok, true);
  assert.equal(judge(s, `${NYT}?tols_title=OTHER%20PLAY%20(PLAY)&pdate=20010316`).ok, false);
  assert.equal(judge(s, `${NYT}?res=1`, { publishDate: 'March 16, 2001' }).ok, true);
  assert.equal(judge(s, `${NYT}?res=1`, { publishDate: 'March 28, 2001' }).ok, false);
  assert.equal(judge(bw('p-tour-2001', 'The Plain Hour', '2001-03-15', { category: 'tour' }), 'https://paper.example/reviews/the-plain-hour-tour-review').ok, false);
  assert.equal(judge(bw('42', '42nd Street', '2001-03-15'), `${NYT}?tols_title=52ND%20STREET%20(PLAY)&pdate=20010316`).ok, false);
});

test('newyorkcitytheatre.com: a numbered review is kept everywhere, its round-ups and listings nowhere', () => {
  const { isBlockedReviewUrl } = require('../../scripts/lib/domain-filters.js');
  const { classifyReviewUrl, submissionNonReviewReason } = require('../../scripts/lib/non-review-url-patterns.js');
  const h = 'https://www.newyorkcitytheatre.com';
  assert.equal(isBlockedReviewUrl(`${h}/reviews/22031`), false);
  assert.equal(classifyReviewUrl(`${h}/reviews/22031`).ok, true);
  assert.equal(submissionNonReviewReason(`${h}/reviews/22031`), null);
  for (const p of ['/news/reviews/123/x', '/shows/x', '/reviews', '/reviews/123/tickets']) {
    assert.equal(isBlockedReviewUrl(h + p), true, p);
    assert.equal(classifyReviewUrl(h + p).ok, false, p);
  }
});
