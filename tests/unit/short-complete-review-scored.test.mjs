/**
 * BRO-10439: a whole review under 1,000 characters was refused by the scorer's body_too_short gate and stamped
 * never-retry, so the critic never reached the site (Boston Globe on the Oh, Mary! tour, 928 chars). Driven through
 * the real functions (CLAUDE.md §15). Texts are invented; the shapes are those of the stored files.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const { useShowsFixture } = require('../../scripts/lib/shows-json-fixture.js');
const { makeTmpDir } = require('../../scripts/lib/tmpdir-for-tests.js');
process.on('exit', useShowsFixture([{ id: 'an-invented-play-2017', title: 'An Invented Play', openingDate: '2017-04-27', category: 'broadway', status: 'closed' }]));
process.env.TS_NODE_PROJECT = new URL('../../scripts/tsconfig.json', import.meta.url).pathname;
require('ts-node/register');

const { isShortCompleteReview, isExemptFromBodyLengthGate, isCapsuleReview, gatedBodyLength } = require('../../scripts/lib/scorable-text');
const { isBlockedFromRescore, isBlockedByStickyRejection, stampTerminalScoringFailure, stampRejectedTextFingerprint } = require('../../scripts/lib/rescore-lifecycle');
const { buildScoringInput } = require('../../scripts/llm-scoring/input-builder');
const { classifyContentTier } = require('../../scripts/lib/content-quality');
const { readScoringPromptVersion } = require('../../scripts/lib/scoring-prompt-version');
const { isUnverifiableWebSearchRow } = require('../../scripts/lib/review-guards');
const { stampSubscriberPaywall } = require('../../scripts/lib/paywall-detector');
const { EnsembleReviewScorer } = require('../../scripts/llm-scoring/ensemble-scorer');

const TOO_SHORT = 'input_validation_failed:body_too_short';
const REVIEW = 'The Lighthouse Keepers asks for an evening of patience and then repays it in full. '
  + 'The director keeps the staging spare, trusting two superb actors to fill a bare room with weather and regret. '
  + 'Mara Quill plays the elder sister with a dry wit that never hides how afraid she is, and Dev Anand matches her '
  + 'line for line. The second act sags for ten minutes as the plot explains itself, and a late song adds nothing to it. '
  + 'The set is a marvel, all rope and salt and lamp oil, and the sound of the sea is never quite gone from the room. '
  + 'It is not a perfect play, and it is a little too fond of its own silences. But the last scene, played almost in '
  + 'the dark, is as moving as anything on this stage all year, and the two of them earn every second of it.';
const BLURB = 'Two sisters keep watch over a remote lighthouse in this new play by Mara Quill. When a stranger arrives in a storm, '
  + 'long-buried secrets come to the surface. The Lighthouse Keepers runs at the Harbor Theatre from March 3 to April 12, with '
  + 'performances Tuesday to Sunday at 7.30pm and matinees on Saturday. Tickets start at $39 and are on sale now at the box office '
  + 'and online. Groups of ten or more receive a discount. The theatre is fully accessible and has a cafe open before each show.';
const MENU = ['Home', 'Menu', 'Subscribe', 'Login', 'Theater > Reviews > The Lighthouse Keepers', 'Related Stories', 'Follow us on Instagram',
  '12 comments', 'Share this', 'Advertisement', 'More in Theater', 'Also on Broadway', 'Tags: theater, harbor, plays', 'Contact', 'About'].join('\n').repeat(2);

const row = (over = {}) => ({ showId: 'the-lighthouse-keepers-2026', showTitle: 'The Lighthouse Keepers', outletId: 'boston-globe',
  outlet: 'The Boston Globe', category: 'broadway', venue: 'Harbor Theatre', contentTier: 'complete', fullText: REVIEW, ...over });
const prepare = (r) => EnsembleReviewScorer.prototype.prepareScoringInput.call({ options: {} }, r);

describe('a complete short review goes to the scorer', () => {
  test('the scorer accepts it', () => {
    assert.ok(REVIEW.length >= 300 && REVIEW.length < 1000);
    assert.equal(isShortCompleteReview(row()), true);
    assert.equal(prepare(row()).ok, true);
  });

  test('a file already stamped body_too_short is picked up again', () => {
    const stamped = row({ rescoreBlockedReason: TOO_SHORT, rescoreBlockedTextLength: REVIEW.length, rescoreBlockedHadExcerpt: false });
    assert.equal(isBlockedFromRescore(stamped), false);
  });

  test('its score is low confidence', () => {
    assert.equal(buildScoringInput(row({ isShortCompleteCopy: true })).confidence, 'low');
    assert.notEqual(buildScoringInput(row()).confidence, 'low');
  });
});

describe('a blurb and a menu page of the same length do not', () => {
  test('a menu page is refused before any model sees it', () => {
    assert.ok(MENU.length >= 300 && MENU.length < 1000);
    // Production tiers every stored text with this classifier; the exemption trusts only its 'complete'.
    const { contentTier } = classifyContentTier(row({ fullText: MENU, contentTier: undefined }));
    assert.equal(contentTier, 'invalid');
    assert.equal(prepare(row({ fullText: MENU, contentTier })).ok, false);
    assert.equal(classifyContentTier(row({ contentTier: undefined })).contentTier, 'complete', 'control: the real review');
  });

  test('a blurb is not exempt even when its stored tier says complete', () => {
    assert.ok(BLURB.length >= 300 && BLURB.length < 1000);
    assert.equal(prepare(row({ fullText: BLURB })).failure.error, TOO_SHORT);
  });

  test('a text the scoreability check or a classifier judged stays out', () => {
    const judged = stampRejectedTextFingerprint(row({ rejectionReason: 'not_a_review', rejectedBy: 'ensemble-scoreability-check', promptVersion: readScoringPromptVersion() }));
    assert.equal(isExemptFromBodyLengthGate(judged), false);
    assert.equal(isBlockedByStickyRejection(judged), true);
    for (const flag of ['isNonReview', 'wrongShow', 'wrongProduction', 'isRoundupArticle']) {
      assert.equal(prepare(row({ [flag]: true })).ok, false, flag);
    }
  });

  test('untrusted tiers, scraps and hand-copied quotes keep the floor', () => {
    for (const contentTier of ['invalid', 'stub', 'needs-rescrape', 'excerpt', undefined]) assert.equal(isShortCompleteReview(row({ contentTier })), false, contentTier);
    assert.equal(isShortCompleteReview(row({ fullText: REVIEW.slice(0, 250) })), false);
    assert.equal(isShortCompleteReview(row({ source: 'manual-excerpt' })), false);
    assert.equal(isShortCompleteReview(row({ multiShowSplitParent: true, contentTier: 'complete', fullText: REVIEW, multiShowSplitTextLength: 100 })), false);
  });
});

describe('the gate judges cleaned text, so the exemptions must too', () => {
  // Stored over 1,000 characters, under 1,000 once the share buttons go.
  const SHARE = '\n\nShare this:\nShare on Facebook (Opens in new window) Facebook\nShare on X (Opens in new window) X\nPrint (Opens in new window) Print\nEmail a link to a friend (Opens in new window) Email';
  const body = REVIEW + ' ' + REVIEW.slice(0, REVIEW.indexOf(' Mara'));
  const padded = body + SHARE;

  test('a page that cleans to under 1,000 characters is scored, whatever its tier or source', () => {
    assert.ok(body.length < 1000 && padded.length >= 1000, `${body.length}/${padded.length}`);
    assert.ok(gatedBodyLength(row({ fullText: padded })) < 1000);
    for (const over of [{ contentTier: 'complete' }, { contentTier: 'truncated' }, { contentTier: 'truncated', source: 'theatre-record' }]) {
      assert.equal(prepare(row({ fullText: padded, ...over })).ok, true, JSON.stringify(over));
    }
    assert.equal(isCapsuleReview(row({ fullText: padded, source: 'theatre-record' })), true);
  });
});

describe('a stamp from an older cleaner', () => {
  const long = REVIEW + ' ' + REVIEW.replaceAll('The ', 'This ') + ' ' + REVIEW;
  const stamped = () => row({ fullText: long, rescoreBlockedReason: TOO_SHORT, rescoreBlockedTextLength: long.length, rescoreBlockedHadExcerpt: false });

  test('is retried once when the gate passes today, and holds if the scorer refuses the same text again', () => {
    assert.ok(long.length >= 1000);
    const file = stamped();
    assert.equal(isBlockedFromRescore(file), false);
    stampTerminalScoringFailure(file, TOO_SHORT);
    assert.equal(isBlockedFromRescore(file), true);
  });

  test('a short page the scorer trimmed and then refused is held, not re-queued on every run', () => {
    const file = row();
    const scorerView = { ...file, __preTrimFullText: file.fullText, multiShowTrim: { originalLength: file.fullText.length }, fullText: file.fullText.slice(0, 400) };
    assert.equal(prepare(scorerView).failure.error, TOO_SHORT);
    stampTerminalScoringFailure(file, TOO_SHORT);
    assert.equal(isExemptFromBodyLengthGate(file), true, 'the stored row still looks fine');
    assert.equal(isBlockedFromRescore(file), true);
  });

  test('a page that only lost its footer before scoring is still the whole review', () => {
    assert.equal(prepare(row({ __preTrimFullText: REVIEW + ' Latest News' })).ok, true);
  });

  test('a stamp from before an exemption existed is reopened', () => {
    const file = stampTerminalScoringFailure(row({ contentTier: 'excerpt' }), TOO_SHORT);
    assert.equal(isBlockedFromRescore(file), true);
    file.contentTier = 'complete'; // the gate's answer changes, the text does not
    assert.equal(isBlockedFromRescore(file), false);
  });

  test("a theatre's own 'in reviews' page is never reopened", () => {
    const file = stamped();
    file.url = 'https://www.oldvictheatre.com/news/the-lighthouse-keepers-in-reviews/';
    assert.equal(isBlockedFromRescore(file), true);
  });

  test('a file the gate still refuses stays blocked', () => {
    const scrap = REVIEW.slice(0, 250);
    assert.equal(isBlockedFromRescore(row({ fullText: scrap, rescoreBlockedReason: TOO_SHORT, rescoreBlockedTextLength: 250, rescoreBlockedHadExcerpt: false })), true);
  });
});

describe('a legacy search row whose page text is a whole short review', () => {
  const search = (over = {}) => row({ source: 'web-search', url: 'https://www.newyorker.com/goings-on-about-town/theatre/x', ...over });
  test('counts as checkable; a page shell or a one-line summary does not', () => {
    assert.equal(isUnverifiableWebSearchRow(search(), { forScoring: true }), false);
    assert.equal(isUnverifiableWebSearchRow(search({ contentTier: 'invalid' }), { forScoring: true }), true);
    assert.equal(isUnverifiableWebSearchRow(search({ contentTier: 'truncated', isNonReview: true }), { forScoring: true }), true);
    // The opening of the article, cut off mid-sentence (Time Out on The Minutes).
    const lede = search({ contentTier: 'truncated', fullText: REVIEW.slice(0, 560) });
    assert.equal(isUnverifiableWebSearchRow(lede, { forScoring: true }), false);
    assert.equal(isUnverifiableWebSearchRow({ ...lede, assignedScore: 63 }), true, 'its old score was the excerpt\'s');
    assert.equal(isUnverifiableWebSearchRow(search({ fullText: BLURB }), { forScoring: true }), true, 'stale complete tier');
    assert.equal(isUnverifiableWebSearchRow(search({ fullText: REVIEW.slice(0, 200) }), { forScoring: true }), true);
  });
  test('a score read from the invented excerpt still keeps it off the site', () => {
    assert.equal(isUnverifiableWebSearchRow(search({ llmScore: { score: 87 }, llmMetadata: { textSource: { type: 'excerpt' } } })), true);
    assert.equal(isUnverifiableWebSearchRow(search({ assignedScore: 87 })), true, 'no record of what it was read from');
    assert.equal(isUnverifiableWebSearchRow(search({ originalScore: '4/5' })), true, 'a star with no source');
    // Same row, page unusable: the scorer's picker returns null, which must read as "hold", not crash.
    const locked = search({ assignedScore: 87, url: 'https://pagesonstages.com/the-lighthouse-keepers/' });
    const marker = '<p>Log in or pay to keep reading</p>';
    assert.equal(stampSubscriberPaywall(locked, marker, locked.url, locked.fullText), true);
    assert.equal(isUnverifiableWebSearchRow(locked, { forScoring: true }), true);
    assert.equal(isUnverifiableWebSearchRow(search({ llmScore: { score: 70 }, llmMetadata: { textSource: { type: 'fullText' } } })), false);
  });
});

const { verifierExcerpt } = require('../../scripts/lib/excerpt-fields.js');
const { isCandidate, scan } = require('../../scripts/audit-stale-score-input.js');
const SEARCH_ROW = {
  showId: 'an-invented-play-2017', outletId: 'observer', criticName: 'A Critic', source: 'web-search', sources: ['web-search'],
  url: 'https://observer.com/2017/04/an-invented-play-review/', dtliExcerpt: 'An invented one-sentence summary.', assignedScore: 80,
  llmScore: { score: 80 }, llmMetadata: { textSource: { type: 'excerpt' } },
};
const SEARCH_PAGE = 'The revival opens on a bare stage, and the director of An Invented Play trusts it enough to leave it that way. The cast finds the anger under the jokes, and the second act lands harder than it has any right to. '.repeat(8);

test('refetching the url does not vouch for the invented excerpt or the score read from it (BRO-10439)', (t) => {
  const refetched = { ...SEARCH_ROW, sources: ['web-search', 'ingest-urls'] };
  assert.equal(isUnverifiableWebSearchRow({ ...refetched, fullText: SEARCH_PAGE }), true, 'refetched, still scored from the excerpt');
  assert.equal(isUnverifiableWebSearchRow({ ...refetched, fullText: SEARCH_PAGE, llmMetadata: { textSource: { type: 'fullText' } } }), false, 'rescored on the page');
  assert.equal(verifierExcerpt(refetched), '', 'its excerpt is still the invented one');
  assert.equal(isUnverifiableWebSearchRow({ ...refetched, sources: ['ingest-urls'], source: 'ingest-urls', fullText: SEARCH_PAGE }), false, 'a plain url submission is not this rule');
  const unknownBasis = { ...SEARCH_ROW, sources: ['web-search'], contentTier: 'complete', fullText: SEARCH_PAGE, llmMetadata: {} };
  const dir = makeTmpDir(t, 'stale-score-');
  mkdirSync(join(dir, SEARCH_ROW.showId));
  writeFileSync(join(dir, SEARCH_ROW.showId, 'observer--rex-reed.json'), JSON.stringify(unknownBasis));
  const show = { id: SEARCH_ROW.showId, title: 'An Invented Play', openingDate: '2017-04-27', category: 'broadway', status: 'closed' };
  assert.equal(scan(dir, new Map([[show.id, show]])).fixable, 1, 'a score with no record of its source is queued for a rescore');
  assert.equal(isCandidate({ ...unknownBasis, sources: ['web-search', 'bww-roundup'] }), true, 'a roundup naming the review does not vouch for its excerpt (BRO-10533)');
});
