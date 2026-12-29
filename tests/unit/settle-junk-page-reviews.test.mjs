// BRO-10085: a review a listing site quotes was hidden because our fetch stored some other page and every judge read
// that page. The settler votes on the quote and sets the page aside. These tests pin: which files it takes, that a
// release clears what explainExclusion reads, that the clear survives the write guard and the push restore, that a
// new real value is never lost, and that the same junk page is not stored again.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const show = { id: 'test-show-2015', title: 'Test Show', openingDate: '2015-03-01', closingDate: '2015-09-01', status: 'closed', category: 'broadway', venue: 'Imperial Theatre', cast: [{ name: 'Ada Lovely' }] };
process.on('exit', require('../../scripts/lib/shows-json-fixture.js').useShowsFixture([show]));
const J = require('../../scripts/lib/junk-page-settlement.js');
const { explainExclusion } = require('../../scripts/lib/review-guards.js');
const { safeWriteReview } = require('../../scripts/lib/review-write-guard.js');
const { reconcileProtectedFields } = require('../../scripts/lib/restore-protected-fields.js');
const { releaseRecord } = require('../../scripts/settle-junk-page-reviews.js');

const QUOTE = 'Test Show arrives at the Imperial Theatre as a bright and generous evening, and Ada Lovely has never been funnier on a stage.';
const JUNK = 'Local weather and traffic for the weekend, with the latest scores from the league and a word on road closures downtown. '.repeat(12);
const FP = '/tmp/junk-page/test-show-2015/usatoday--jane-critic.json';
const base = (over = {}) => ({
  showId: show.id, outletId: 'usatoday', outlet: 'USA Today', criticName: 'Jane Critic', publishDate: '2015-03-02',
  url: 'https://www.usatoday.com/story/life/theater/2015/03/02/test-show-review/1/', sources: ['dtli'], dtliUrl: 'https://didtheylikeit.com/shows/test-show/',
  dtliExcerpt: QUOTE, fullText: JUNK, contentTier: 'invalid', assignedScore: 22, llmScore: { score: 22, confidence: 'high' }, ...over,
});
const HIDDEN = {
  nonReview: { isNonReview: true, isNonReviewReason: 'auto (not a review): news' },
  rejectionReason: { rejectionReason: 'not_a_review', rejectedAt: '2026-01-01', rejectedBy: ['a', 'b'], rejectionReasoning: 'news page' },
  cvWrongArticleHighConfidence: { contentVerification: { wrongArticle: true, confidence: 'high', articleType: 'news' } },
};
const votes = (...v) => v.map((verdict, i) => ({ model: `m${i}`, verdict }));

test('takes a review whose stored page does not hold the listed quote, and only that', () => {
  assert.equal(J.junkPageCase(base(HIDDEN.nonReview), { rule: 'nonReview' }).ok, true);
  const why = (d, ctx) => J.junkPageCase(d, ctx).why;
  assert.equal(why(base({ ...HIDDEN.nonReview, fullText: `${JUNK} ${QUOTE}` }), { rule: 'nonReview' }), 'the page holds the quote');
  assert.equal(why(base({ dtliExcerpt: null }), { rule: 'nonReview' }), 'no listed quote');
  assert.equal(why(base({ wrongProduction: true }), { rule: 'nonReview' }), 'another verdict stands');
  assert.equal(why(base(), { rule: null }), 'hidden by another rule or live');
  assert.equal(why(base({ wrongShow: true, fullText: null }), { rule: 'wrongShow' }), 'verdict was about the quote');
  assert.equal(J.junkPageCase(base(), { rule: null, sharedBody: true }).ok, true);
});

test('quotes the deleted AI search step invented are not evidence', () => {
  // The step wrote the same made-up sentence into several listing fields.
  const invented = base({ sources: ['web-search', 'dtli'], bwwExcerpt: QUOTE });
  assert.deepEqual(J.listedQuotes(invented), []);
  assert.equal(J.listedQuotes(base({ sources: ['web-search', 'dtli'] })).length, 1, 'a quote with its own listing page stays');
  assert.equal(J.listedQuotes(base({ sources: ['web-search', 'dtli'], dtliUrl: null })).length, 0);
});

test('release needs at least two answers and every one of them', () => {
  assert.equal(J.decide(votes('review', 'review')), 'release');
  assert.equal(J.decide(votes('review', 'review', 'not_review')), 'stands');
  assert.equal(J.decide(votes('review', null)), 'failed');
});

test('a release lifts each page rule, and the clear survives the write guard and the push restore', () => {
  for (const [rule, flags] of Object.entries(HIDDEN)) {
    const d = base(flags);
    assert.equal(explainExclusion(d, show, FP), rule);
    const { next } = releaseRecord(d, show, FP, { rule, votes: { review: 2 }, explain: explainExclusion });
    assert.ok(next, rule);
    assert.equal(next.needsRescore, true);
    assert.equal(next.assignedScore, null, 'a score read off the junk page goes with it');
    assert.equal(next.dtliExcerpt, QUOTE);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'junk-page-'));
    try {
      const file = path.join(dir, show.id, 'usatoday--jane-critic.json');
      fs.mkdirSync(path.dirname(file));
      fs.writeFileSync(file, JSON.stringify(d));
      assert.ok(safeWriteReview(file, next));
      const written = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.equal(explainExclusion(written, show, FP), null, `${rule} after the write guard`);
      reconcileProtectedFields(written, d, null, { staleCheckoutGuard: true });
      assert.equal(explainExclusion(written, show, FP), null, `${rule} after the push restore`);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
});

test('a value written after the clear is real and is not treated as the stale one', () => {
  const d = base(HIDDEN.nonReview);
  const next = J.setJunkPageAside(d);
  assert.equal(J.junkPageClearedField('isNonReviewReason', next, d), true);
  assert.equal(J.junkPageClearedField('isNonReviewReason', next, { ...d, isNonReviewReason: 'a later verdict' }), false);
  assert.equal(J.junkPageClearedField('assignedScore', next, { ...next, assignedScore: 22 }), false, 'the other copy is already past this clear');
});

test('the same junk page, or one that never names the show, is refused; a page with the quote or the show is stored', () => {
  const next = J.setJunkPageAside(base(HIDDEN.nonReview));
  assert.equal(J.refusesArrivingPage(next, JUNK, false), true);
  assert.equal(J.refusesArrivingPage(next, 'Another page. '.repeat(100), true), true);
  assert.equal(J.refusesArrivingPage(next, 'Test Show, reviewed at length. '.repeat(100), false), false);
  assert.equal(J.refusesArrivingPage(next, `Intro. ${QUOTE} More.`, true), false);
  assert.equal(J.refusesArrivingPage(base({ dtliExcerpt: null, fullText: null }), JUNK, true), false, 'no quote to stand on: the usual wrong-article rule decides');
});

test('a settled quote is not voted on again until it changes', () => {
  const d = J.stampVerdict(base(HIDDEN.nonReview), { decision: 'stands', votes: { not_review: 2 } });
  assert.equal(J.settled(d), true);
  assert.equal(J.settled({ ...d, dtliExcerpt: `${QUOTE} And more.` }), false);
  assert.equal(J.settled(J.stampVerdict(base(), { decision: 'failed' })), false);
});

test('the collector storing the junk page again (body quarantined, its own verdict) is undone without a second vote', () => {
  const explain = (d) => explainExclusion(d, show, FP);
  const first = releaseRecord(base(HIDDEN.nonReview), show, FP, { rule: 'nonReview', votes: { review: 3 }, explain }).next;
  assert.equal(first.needsRefetch, true);
  const again = { ...first, fullText: null, wrongFullText: JUNK, contentTier: 'invalid', ...HIDDEN.cvWrongArticleHighConfidence };
  const rule = explain(again);
  assert.ok(rule);
  assert.equal(J.junkPageCase(again, { rule }).ok, true);
  assert.equal(J.releasedBefore(again), true);
  const r = releaseRecord(again, show, FP, { rule, votes: first[J.STAMP].votes, explain, again: true });
  assert.equal(r.still, null);
  assert.equal(r.next.needsRefetch, false); // or the same link would bring it back every few hours
  assert.equal(J.releasedBefore(J.stampVerdict(base(), { decision: 'stands', votes: { not_review: 2 } })), false);
});

test('a listing import cannot fill a removed link back in, and another link is taken', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'junk-link-'));
  const fp = path.join(dir, 'review-texts', show.id, 'usatoday--jane-critic.json');
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  const aside = J.setJunkPageAside(base(HIDDEN.nonReview), { rule: 'listingPageUrl' });
  const removed = J.dropJunkLink(aside);
  assert.equal(removed.url, null);
  fs.writeFileSync(fp, JSON.stringify(removed));
  safeWriteReview(fp, { ...removed, url: aside.url });
  assert.equal(JSON.parse(fs.readFileSync(fp, 'utf8')).url, null);
  const real = 'https://www.usatoday.com/story/life/theater/2015/03/02/another-link/2/';
  safeWriteReview(fp, { ...removed, url: real });
  assert.equal(JSON.parse(fs.readFileSync(fp, 'utf8')).url, real);
  assert.equal(J.isRemovedLink(J.setJunkPageAside(removed, { rule: 'nonReview', again: true }), aside.url), true);
});

test('a rating read off the junk page goes with it; one a listing supplied stays', () => {
  const star = (originalScoreSource, scoreSource) => J.setJunkPageAside(base({ originalScore: '4/5', originalScoreNormalized: 80, originalScoreSource, scoreSource })).originalScore;
  assert.equal(star('json-ld'), null);
  assert.equal(star('css-stars'), null);
  assert.equal(star('telegraph-svg-stars', 'anchored-v6'), null);
  assert.equal(star('show-score-stars'), '4/5');
  assert.equal(star(null, 'lbo-css-stars'), '4/5');
  assert.equal(star(null, 'anchored-v6'), '4/5');
  assert.doesNotThrow(() => J.setJunkPageAside(base({ url: null, previousUrl: 'https://a.com/x', urlDiscoveryMethod: 'serp' })));
});

// BRO-10200: the live settler reads only the stored page. On Dec 27-29 2026 it hid again reviews this settler had brought
// back on their quote (a new fetch had stored another wrong page), and its approval then kept this settler out for good.
const { applyPlan, planRow } = require('../../scripts/lib/live-wrong-production-settlement.js');
const { approvedFixBinding, hasApprovedFlag } = require('../../scripts/lib/approved-fix-flag.js');
const LINK = 'https://www.usatoday.com/story/1/'; // a link that does not say "review", so the live settler may flag it
const liveSettlerHides = (d) => {
  const plan = planRow(d, { tally: { outcome: 'majority', verdict: 'not_review', answered: 3, counts: { not_review: 3 } }, articleDoubt: true });
  assert.equal(plan.action, 'flag-not-a-review');
  return applyPlan(structuredClone(d), plan);
};
const planHides = (d, reason, fixId = 'plan-1') => {
  const next = { ...structuredClone(d), isNonReview: true, isNonReviewReason: reason };
  next.approvedFixes = [...(d.approvedFixes || []), { fixId, field: 'isNonReviewReason', newValue: reason }, { fixId, field: 'isNonReview', newValue: true, boundTo: approvedFixBinding(next) }];
  return next;
};

test('a "not a review" verdict on the stored page does not keep the quoted review hidden, and the release holds', () => {
  const live = base({ url: LINK });
  for (const d of [liveSettlerHides(live), planHides(live, 'manual (not a review): stored body is a travel advertorial')]) {
    assert.equal(hasApprovedFlag(d, 'isNonReview'), true);
    assert.equal(explainExclusion(d, show, FP), 'nonReview');
    assert.equal(J.junkPageCase(d, { rule: 'nonReview' }).ok, true);
    const { next, still } = releaseRecord(d, show, FP, { rule: 'nonReview', votes: { review: 3 }, explain: explainExclusion });
    assert.equal(still, null);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'junk-page-'));
    try {
      const file = path.join(dir, show.id, 'usatoday--jane-critic.json');
      fs.mkdirSync(path.dirname(file));
      fs.writeFileSync(file, JSON.stringify(d));
      assert.ok(safeWriteReview(file, next));
      const written = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.equal(explainExclusion(written, show, FP), null, 'after the write guard');
      reconcileProtectedFields(written, d, null, { staleCheckoutGuard: true });
      assert.equal(explainExclusion(written, show, FP), null, 'after the push restore');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
});

test('an approved verdict on the review itself, on another flag, or not tied to the page still stands', () => {
  const live = base({ url: LINK });
  const why = (d) => J.junkPageCase(d, { rule: 'nonReview' }).why;
  assert.equal(why(planHides(live, 'manual (not a review): interview with the star')), 'set by hand');
  assert.equal(why(planHides(live, 'a preview, not a review')), 'an approved fix hid it');
  const page = planHides(live, 'manual (not a review): stored body is a travel advertorial');
  assert.equal(why({ ...page, approvedFixes: page.approvedFixes.map(({ boundTo, ...f }) => f) }), 'set by hand');
  assert.equal(why({ ...page, _locked: true }), 'set by hand');
  const alsoOther = { ...page, wrongShow: true, approvedFixes: [...page.approvedFixes, { fixId: 'plan-1', field: 'wrongShow', newValue: true, boundTo: approvedFixBinding(page) }] };
  assert.equal(why(alsoOther), 'an approved fix hid it');
  // Someone else's approval about the review itself, still in force, under a later page verdict.
  const interview = planHides(live, 'manual (not a review): interview with the star');
  assert.equal(why(planHides(interview, 'manual (not a review): stored body is a travel advertorial', 'plan-2')), 'set by hand');
  assert.equal(why(liveSettlerHides({ ...interview, isNonReview: false })), 'an approved fix hid it');
  // A reason written by hand after the settler's vote is a later verdict.
  assert.equal(why({ ...liveSettlerHides(live), isNonReviewReason: 'manual (not a review): interview with the star' }), 'set by hand');
  // The same with the page changed since, so the settler's approval no longer counts.
  assert.equal(why({ ...liveSettlerHides(live), fullText: `${JUNK} More.`, isNonReviewReason: 'manual (not a review): interview with the star' }), 'set by hand');
});

test('an approval about an earlier page does not block the quote vote on the page stored now', () => {
  const old = planHides(base({ url: LINK, fullText: 'An earlier page. '.repeat(60) }), 'manual (not a review): interview with the star');
  const now = liveSettlerHides({ ...old, isNonReview: null, isNonReviewReason: null, fullText: JUNK });
  assert.equal(J.junkPageCase(now, { rule: 'nonReview' }).ok, true);
});
