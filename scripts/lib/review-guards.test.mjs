import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
// content-verifier (required below for contentHash) reads data/shows.json; point it at a
// fixture so this test stays in test.yml's blocking batch (live-data-lane gate).
process.on('exit', require('./shows-json-fixture.js').useShowsFixture([]));
const {
  isRejectedNonReview,
  isNonReviewDemotedByFreshCV,
  isRetrieved,
  blocksRediscovery,
  hasValidScore,
  hasAggregatorExcerpt,
  isIncludableForRebuild,
  isLikelyStaleRoundupFlag,
  isStaleCvPromotedWrongProduction,
  isStaleCvPromotedWrongShow,
  computeCvIsStale,
  isStaleCvNonReviewVerdictOverruled,
  isMisFamilyCvPromotedWrongShow,
  cvSameVerdictWindow,
  shouldPromoteViaStaleCvReasonFallback,
  isReviewContentTrustworthy,
} = require('./review-guards.js');

/* ──────────────────────────────────────────────────────────────────────────
 * T1-retrieval canonical predicates (Sprint 1, task #291).
 *
 * Fixtures are the five real 2026-07-21 files, trimmed to the classification-
 * relevant fields (verified by reading the live review-texts corpus):
 *   AP/Beaches feature   beaches-2026/ap--mark-kennedy.json
 *   THR interview        hollywood-reporter interview shape
 *   BN news              broadwaynews news shape
 *   Cyrano garbage       cyrano-de-bergerac-west-end-2026/ap--unknown.json
 *   Grace stale-flag     grace-pervades-west-end-2026/guardian--mark-lawson.json
 * ────────────────────────────────────────────────────────────────────────── */

// 1. AP feature: CV feature + wrongArticle high + wrongProduction + invalid, no text.
const AP_BEACHES_FEATURE = {
  outletId: 'ap',
  contentTier: 'invalid',
  wrongProduction: true,
  wrongShow: true,
  contentVerification: { articleType: 'feature', wrongArticle: true, confidence: 'high' },
};

// 2. THR interview: CV interview type, no other flags.
const THR_INTERVIEW = {
  outletId: 'hollywood-reporter',
  contentTier: 'excerpt',
  fullText: 'x'.repeat(1200),
  contentVerification: { articleType: 'interview', wrongArticle: true, confidence: 'high' },
};

// 3. BN news: CV news type.
const BN_NEWS = {
  outletId: 'broadway-news',
  contentTier: 'excerpt',
  fullText: 'x'.repeat(900),
  contentVerification: { articleType: 'news', wrongArticle: true, confidence: 'high' },
};

// 4. Cyrano garbage: invalid tier + wrongProduction, no text/score.
const CYRANO_GARBAGE = {
  outletId: 'ap',
  contentTier: 'invalid',
  wrongProduction: true,
};

// 5. Grace stale-flag: real, scored review carrying a STALE wrongProduction flag
//    (no manual clear yet). Mis-attribution, NOT a non-review.
const GRACE_STALE_WRONGPROD = {
  outletId: 'guardian',
  contentTier: 'complete',
  wrongProduction: true,
  fullText: 'A substantial, real Guardian review of Grace Pervades. '.repeat(40),
  llmScore: { score: 80, band: 'anchored-v6' },
};

// ── isRejectedNonReview: the four non-review encodings ──────────────────────

test('AP/Beaches feature → rejected non-review (cv feature + wrongArticle + invalid)', () => {
  assert.equal(isRejectedNonReview(AP_BEACHES_FEATURE), true);
});

test('THR interview → rejected non-review (cv articleType interview)', () => {
  assert.equal(isRejectedNonReview(THR_INTERVIEW), true);
});

test('BN news → rejected non-review (cv articleType news)', () => {
  assert.equal(isRejectedNonReview(BN_NEWS), true);
});

test('Cyrano garbage → rejected non-review (contentTier invalid, no manual clear)', () => {
  assert.equal(isRejectedNonReview(CYRANO_GARBAGE), true);
});

// ── The critical counter-example: stale wrongProduction is NOT a non-review ──

test('Grace stale wrongProduction flag → NOT a rejected non-review (mis-attribution, real review)', () => {
  assert.equal(isRejectedNonReview(GRACE_STALE_WRONGPROD), false);
});

// ── isRejectedNonReview: exclusions and escape hatches ──────────────────────

test('wrong_production rejectionReason alone (no invalid, no CV non-review type) is NOT a non-review', () => {
  assert.equal(isRejectedNonReview({ outletId: 'nytimes', rejectionReason: 'wrong_production', fullText: 'real' }), false);
});

test('wrong_show rejectionReason alone is NOT a non-review', () => {
  assert.equal(isRejectedNonReview({ outletId: 'nytimes', rejectionReason: 'wrong_show', fullText: 'real' }), false);
});

test('not_a_review rejectionReason (non-star outlet) → non-review', () => {
  assert.equal(isRejectedNonReview({ outletId: 'nytimes', rejectionReason: 'not_a_review' }), true);
});

test('garbage_text rejectionReason → non-review', () => {
  assert.equal(isRejectedNonReview({ outletId: 'nytimes', rejectionReason: 'garbage_text' }), true);
});

test('truncated_text is a fetch-quality failure, NOT a non-review', () => {
  assert.equal(isRejectedNonReview({ outletId: 'nytimes', rejectionReason: 'truncated_text', fullText: 'x'.repeat(2000) }), false);
});

test('manual clear escapes the invalid-tier non-review classification', () => {
  const cleared = { ...AP_BEACHES_FEATURE, wrongProductionManualClear: true };
  assert.equal(isRejectedNonReview(cleared), false);
});

test('json-ld star not_a_review at a known-star outlet is a scored verdict, NOT a non-review', () => {
  const { KNOWN_STAR_OUTLETS } = require('./score-extractors');
  const starOutlet = [...KNOWN_STAR_OUTLETS][0];
  const file = {
    outletId: starOutlet,
    rejectionReason: 'not_a_review',
    aggregatorStarsSource: 'json-ld',
    aggregatorStars: 4,
  };
  assert.equal(isRejectedNonReview(file), false);
});

test('medium-confidence cv.wrongArticle on a review-type file is NOT a non-review (matches rebuild high-only gate)', () => {
  assert.equal(isRejectedNonReview({
    outletId: 'nytimes',
    contentTier: 'complete',
    fullText: 'A real review. '.repeat(50),
    contentVerification: { articleType: 'review', wrongArticle: true, confidence: 'medium' },
  }), false);
});

test('high-confidence cv.wrongArticle (no non-review articleType) IS a non-review', () => {
  assert.equal(isRejectedNonReview({
    outletId: 'nytimes',
    contentTier: 'complete',
    fullText: 'x'.repeat(500),
    contentVerification: { articleType: 'other', wrongArticle: true, confidence: 'high' },
  }), true);
});

test('clean CV review type with text → NOT a non-review', () => {
  assert.equal(isRejectedNonReview({
    outletId: 'nytimes',
    contentTier: 'complete',
    fullText: 'A real review. '.repeat(50),
    contentVerification: { articleType: 'review', wrongArticle: false },
  }), false);
});

test('null / undefined data → false (never throws)', () => {
  assert.equal(isRejectedNonReview(null), false);
  assert.equal(isRejectedNonReview(undefined), false);
});

// ── isRetrieved / blocksRediscovery: the RETRIEVED axis (S1-T2) ─────────────

test('scoreable file (text + score) is retrieved and blocks rediscovery', () => {
  const scored = { outletId: 'nytimes', contentTier: 'complete', fullText: 'A real review. '.repeat(50), llmScore: { score: 88 } };
  assert.equal(isRetrieved(scored), true);
  assert.equal(blocksRediscovery(scored), true);
});

test('rejected-feature file is NOT retrieved and does NOT block rediscovery', () => {
  assert.equal(isRetrieved(AP_BEACHES_FEATURE), false);
  assert.equal(blocksRediscovery(AP_BEACHES_FEATURE), false);
});

test('manual-cleared file blocks rediscovery even with no other content', () => {
  const cleared = { outletId: 'nytimes', wrongProduction: true, wrongProductionManualClear: true };
  assert.equal(isRetrieved(cleared), true);
  assert.equal(blocksRediscovery(cleared), true);
});

test('Grace stale wrongProduction (real, scored review) is retrieved → blocks rediscovery', () => {
  assert.equal(isRetrieved(GRACE_STALE_WRONGPROD), true);
  assert.equal(blocksRediscovery(GRACE_STALE_WRONGPROD), true);
});

test('cross-market-excluded file WITH full text still blocks rediscovery (retrieved != rebuild-included)', () => {
  // isIncludableForRebuild would exclude this via the cross-market context guard,
  // but we physically hold the outlet's review text — do NOT reopen discovery.
  const crossMarket = {
    outletId: 'guardian',
    contentTier: 'complete',
    fullText: 'A real West End review syndicated to a US-market show slot. '.repeat(30),
    crossOutletDuplicate: false,
  };
  assert.equal(isRetrieved(crossMarket), true);
  assert.equal(blocksRediscovery(crossMarket), true);
});

test('scored wrongProduction FP (Proof-2026-04-17 class) stays retrieved → keeps blocking URL rediscovery', () => {
  const scoredWrongProdFp = {
    outletId: 'nytimes',
    contentTier: 'complete',
    wrongProduction: true, // FP flag, but the review was scored
    fullText: 'A real review that a wrongProduction FP flag was set on. '.repeat(30),
    llmScore: { score: 74 },
  };
  assert.equal(isRetrieved(scoredWrongProdFp), true);
  assert.equal(blocksRediscovery(scoredWrongProdFp), true);
});

test('aggregator excerpt (no first-party text) counts as retrieved content', () => {
  assert.equal(hasAggregatorExcerpt({ bwwExcerpt: 'raved…' }), true);
  assert.equal(isRetrieved({ outletId: 'showscore', bwwExcerpt: 'raved…' }), true);
});

test('empty stub (no text, no score, no clear) is NOT retrieved → discovery reopens', () => {
  const emptyStub = { outletId: 'times-uk', contentTier: 'excerpt', fullText: '' };
  assert.equal(isRetrieved(emptyStub), false);
  assert.equal(blocksRediscovery(emptyStub), false);
});

test('null / undefined data → not retrieved (never throws)', () => {
  assert.equal(isRetrieved(null), false);
  assert.equal(blocksRediscovery(undefined), false);
});

// ── hasValidScore: the SCORED axis's score-presence half (S1-T2) ────────────

test('hasValidScore recognizes each score path', () => {
  assert.equal(hasValidScore({ humanReviewScore: 90 }), true);
  assert.equal(hasValidScore({ adjudicatedScore: 55 }), true);
  assert.equal(hasValidScore({ llmScore: { score: 72 } }), true);
  assert.equal(hasValidScore({ assignedScore: 61 }), true);
  assert.equal(hasValidScore({ aggregatorStars: 4 }), true);
  assert.equal(hasValidScore({ originalScoreNormalized: 80, originalScore: '4/5' }), true);
});

test('hasValidScore rejects unparseable originalScore and empty data', () => {
  assert.equal(hasValidScore({ originalScore: 'N/A' }), false);
  assert.equal(hasValidScore({ originalScore: '4/5', originalScoreCleared: true }), false);
  assert.equal(hasValidScore({}), false);
  assert.equal(hasValidScore(null), false);
});

// ── isIncludableForRebuild: excerpt-only fallback (task #501) ───────────────
// fullText:null + bwwExcerpt (paywalled outlet recovered via roundup excerpt fallback,
// contentTier: 'excerpt') must be includable — getScorableText() in llm-scoring/index.ts
// builds LLM prompts from these same excerpt fields, so the rebuild gate must agree.

test('excerpt-only review (fullText:null, bwwExcerpt present) is includable for rebuild', () => {
  const wsjExcerptOnly = {
    outletId: 'wsj',
    contentTier: 'excerpt',
    fullText: null,
    bwwExcerpt: 'A real critical excerpt recovered from a BroadwayWorld roundup article. '.repeat(10),
  };
  assert.equal(isIncludableForRebuild(wsjExcerptOnly), true);
});

test('excerpt-only review with no recognized excerpt field and no signal is NOT includable', () => {
  const noExcerptNoSignal = {
    outletId: 'wsj',
    contentTier: 'excerpt',
    fullText: null,
  };
  assert.equal(isIncludableForRebuild(noExcerptNoSignal), false);
});

/* ──────────────────────────────────────────────────────────────────────────
 * #651 (Notion 3ad637c5) — authenticity guard false positives.
 * Fixtures trimmed from the live 2026-07-30 corpus (JCS Palladium, Heathers
 * Off-West End, Tender Off-West-End — the 3 confirmed live suppressions).
 * ────────────────────────────────────────────────────────────────────────── */

test('isLikelyStaleRoundupFlag Signal B: JCS whatsonstage--sarah-crompton — manual flag cites a stale roundup URL, url was corrected in place afterward', () => {
  const jcs = {
    isRoundupArticle: true,
    fullText: 'x'.repeat(900),
    contentTier: 'complete',
    isFullReview: true,
    url: 'https://www.whatsonstage.com/news/jesus-christ-superstar-with-sam-ryder-in-london-and-on-tour-review_1726828/',
    roundupFlagNote: 'manual 2026-07-08: WOS review round-up (did-sam-ryder-reach-for-the-stars-...-review-round-up_1726870) — one 902-word roundup quoting 7 critics exploded into per-critic files.',
    urlUpdatedAt: '2026-07-09T07:06:35.415Z',
  };
  assert.equal(isLikelyStaleRoundupFlag(jcs), true);
});

test('isLikelyStaleRoundupFlag Signal B: does NOT fire when url was NOT updated after the flag date', () => {
  const stillRoundupUrl = {
    isRoundupArticle: true,
    fullText: 'x'.repeat(900),
    contentTier: 'invalid',
    url: 'https://www.whatsonstage.com/news/review-round-up-critics-coo-over-to-kill-a-mockingbird_104/',
    roundupFlagNote: 'manual 2026-07-09: WOS review round-up page as review (isRoundupUrl auto-setter is enrichment-gated and had not run)',
    urlDiscoveredAt: '2026-04-21T11:40:57.532Z', // BEFORE the flag date — not a later correction
  };
  assert.equal(isLikelyStaleRoundupFlag(stillRoundupUrl), false);
});

test('isLikelyStaleRoundupFlag Signal B: does NOT fire when the numeric article ID matches (same article, not corrected)', () => {
  const sameArticle = {
    isRoundupArticle: true,
    fullText: 'x'.repeat(900),
    contentTier: 'complete',
    url: 'https://www.whatsonstage.com/news/foo-review-round-up_1726870/',
    roundupFlagNote: 'manual 2026-07-08: WOS review round-up (foo-review-round-up_1726870)',
    urlUpdatedAt: '2026-07-09T07:06:35.415Z',
  };
  assert.equal(isLikelyStaleRoundupFlag(sameArticle), false);
});

test('isLikelyStaleRoundupFlag: original Signal A (whitelisted individual-review URL + isFullReview) still works', () => {
  const clydeFitch = {
    isRoundupArticle: true,
    fullText: 'x'.repeat(900),
    isFullReview: true,
    url: 'https://www.clydefitchreport.com/2026/07/some-review/',
  };
  assert.equal(isLikelyStaleRoundupFlag(clydeFitch), true);
});

test('isStaleCvPromotedWrongProduction: Heathers case — Auto-adjudicated note (no wrongProductionReason) + affirming high-conf CV + ensemble score self-heals', () => {
  const heathers = {
    wrongProduction: true,
    wrongProductionNote: 'Auto-adjudicated: national-tour. The review explicitly states this is a London production "before it embarks on tour."',
    publishDate: '2026-07-14',
    url: 'https://www.londonboxoffice.co.uk/news/post/review-heathers-the-musical-arts-at-marble-arch',
    show: null,
    contentVerification: { isValid: true, confidence: 'high', wrongProduction: false, wrongArticle: false, verifiedAt: '2026-07-15T00:00:00.000Z' },
    llmScore: { score: 78, confidence: 'high' },
    ensembleData: { needsReview: false, modelAgreement: 'All 3 models agree: Positive' },
  };
  assert.equal(isStaleCvPromotedWrongProduction(heathers, false), true);
});

test('isStaleCvPromotedWrongProduction: plain wrongProductionNote WITHOUT the Auto-adjudicated: prefix does not match on note alone', () => {
  const humanNote = {
    wrongProduction: true,
    wrongProductionNote: 'Pre-opening guard: pre-window date',
    contentVerification: { isValid: true, confidence: 'high', wrongProduction: false, wrongArticle: false },
    llmScore: { score: 78, confidence: 'high' },
  };
  assert.equal(isStaleCvPromotedWrongProduction(humanNote, false), false);
});

test('isStaleCvPromotedWrongProduction: Auto-adjudicated note still respects manual clear', () => {
  const manuallyCleared = {
    wrongProduction: true,
    wrongProductionNote: 'Auto-adjudicated: national-tour.',
    wrongProductionManualClear: true,
    contentVerification: { isValid: true, confidence: 'high', wrongProduction: false, wrongArticle: false },
    llmScore: { score: 78, confidence: 'high' },
  };
  assert.equal(isStaleCvPromotedWrongProduction(manuallyCleared, false), false);
});

// isStaleCvPromotedWrongShow (BRO-168) — the girl-interrupted-off-broadway-2026
// talkinbroadway--unknown.json case that motivated the fix: wrongShow=true +
// contentVerificationPromoted stamped from an old CV snapshot, while its own
// contentVerification block (verifiedBy llm:openai, high confidence) already
// affirms isValid:true/wrongArticle:false/wrongProduction:false. Fields trimmed
// to what the predicate reads (verified against the real pre-fix file, task
// #1021 git history).
const GIRL_INTERRUPTED_TB_STUB = {
  wrongShow: true,
  contentVerificationPromoted: 'rebuild: promoted from contentVerification (llm:claude-haiku, high)',
  contentVerification: {
    isValid: true,
    confidence: 'high',
    wrongArticle: false,
    wrongProduction: false,
    isFilmTv: false,
    verifiedBy: 'llm:openai',
    verifiedAt: '2026-06-05T23:55:34.160Z',
  },
};

test('isStaleCvPromotedWrongShow: girl-interrupted TB stub (task #1021 real case) self-heals', () => {
  assert.equal(isStaleCvPromotedWrongShow(GIRL_INTERRUPTED_TB_STUB, false), true);
});

test('isStaleCvPromotedWrongShow: BRO-6474 approved wrongShow survives a stale clean CV verdict', () => {
  const { applyReviewFieldEdit } = require('./review-field-edit.js');
  for (const verifiedBy of ['heuristic', 'llm:openai']) {
    const record = {
      ...GIRL_INTERRUPTED_TB_STUB,
      wrongShow: false,
      contentVerification: { ...GIRL_INTERRUPTED_TB_STUB.contentVerification, verifiedBy },
    };
    const applied = applyReviewFieldEdit(record,
      { field: 'wrongShow', oldValue: false, newValue: true },
      { fixId: 'bro-6474-2', at: '2026-11-01T00:00:00.000Z' });
    assert.equal(applied.ok, true);
    assert.equal(isStaleCvPromotedWrongShow(applied.record, false), false, verifiedBy);
  }
});

test('isStaleCvPromotedWrongShow: an approval for replaced content does not prevent recovery', () => {
  const { approvedFixBinding } = require('./approved-fix-flag.js');
  const old = { ...GIRL_INTERRUPTED_TB_STUB, fullText: 'Original article.' };
  const record = {
    ...old,
    fullText: 'Replacement review.',
    approvedFixes: [{ field: 'wrongShow', newValue: true, boundTo: approvedFixBinding(old) }],
  };
  assert.equal(isStaleCvPromotedWrongShow(record, false), true);
});

test('isStaleCvPromotedWrongShow: does not fire without wrongShow=true', () => {
  const f = { ...GIRL_INTERRUPTED_TB_STUB, wrongShow: false };
  assert.equal(isStaleCvPromotedWrongShow(f, false), false);
});

test('isStaleCvPromotedWrongShow: does not fire when cvIsStale is true', () => {
  assert.equal(isStaleCvPromotedWrongShow(GIRL_INTERRUPTED_TB_STUB, true), false);
});

test('isStaleCvPromotedWrongShow: does not fire without the contentVerificationPromoted provenance stamp', () => {
  const { contentVerificationPromoted, ...f } = GIRL_INTERRUPTED_TB_STUB;
  assert.equal(isStaleCvPromotedWrongShow(f, false), false);
});

test('isStaleCvPromotedWrongShow: does not fire on medium confidence (stricter than the promote path)', () => {
  const f = { ...GIRL_INTERRUPTED_TB_STUB, contentVerification: { ...GIRL_INTERRUPTED_TB_STUB.contentVerification, confidence: 'medium' } };
  assert.equal(isStaleCvPromotedWrongShow(f, false), false);
});

test('isStaleCvPromotedWrongShow: does not fire when CV still says wrongArticle/wrongProduction/isFilmTv', () => {
  const wrongArticle = { ...GIRL_INTERRUPTED_TB_STUB, contentVerification: { ...GIRL_INTERRUPTED_TB_STUB.contentVerification, wrongArticle: true } };
  const wrongProduction = { ...GIRL_INTERRUPTED_TB_STUB, contentVerification: { ...GIRL_INTERRUPTED_TB_STUB.contentVerification, wrongProduction: true } };
  const filmTv = { ...GIRL_INTERRUPTED_TB_STUB, contentVerification: { ...GIRL_INTERRUPTED_TB_STUB.contentVerification, isFilmTv: true } };
  assert.equal(isStaleCvPromotedWrongShow(wrongArticle, false), false);
  assert.equal(isStaleCvPromotedWrongShow(wrongProduction, false), false);
  assert.equal(isStaleCvPromotedWrongShow(filmTv, false), false);
});

test('isStaleCvPromotedWrongShow: respects a manual/override clear', () => {
  const f = { ...GIRL_INTERRUPTED_TB_STUB, wrongShowManualClear: true };
  assert.equal(isStaleCvPromotedWrongShow(f, false), false);
});

test('isStaleCvPromotedWrongShow: does not fire without a contentVerification block at all', () => {
  const { contentVerification, ...f } = GIRL_INTERRUPTED_TB_STUB;
  assert.equal(isStaleCvPromotedWrongShow(f, false), false);
});

test('isStaleCvPromotedWrongShow: combo file (wrongProduction ALSO true) still self-heals wrongShow — the review stays excluded via wrongProduction, this just clears the stale/redundant wrongShow label', () => {
  const f = { ...GIRL_INTERRUPTED_TB_STUB, wrongProduction: true };
  assert.equal(isStaleCvPromotedWrongShow(f, false), true);
});

// Regression guard (Codex adversarial review, 2026-08-14): a live corpus scan
// found 500 files where wrongShow=true was set by an UNRELATED writer
// (audit-cross-show-url-collisions.js, classify-wrong-show.js's LLM
// classifier, the collector) while a stale contentVerificationPromoted stamp
// from an EARLIER, unrelated promotion sat untouched on the same file. Without
// the wrongShowReason-consistency gate, isStaleCvPromotedWrongShow would
// wrongly clear a correctly-set, CV-unrelated wrongShow flag.
test('isStaleCvPromotedWrongShow: does NOT fire when wrongShowReason indicates a non-CV writer (real corpus pattern — cross-show URL collision)', () => {
  const f = { ...GIRL_INTERRUPTED_TB_STUB, wrongShowReason: 'Cross-show URL collision: review belongs to some-other-show-2026 (title mismatch)' };
  assert.equal(isStaleCvPromotedWrongShow(f, false), false);
});

test('isStaleCvPromotedWrongShow: does NOT fire when wrongShowReason indicates the collector classifier (real corpus pattern)', () => {
  const f = { ...GIRL_INTERRUPTED_TB_STUB, wrongShowReason: 'Collector LLM: not a review (interview, confidence: high) — This is a pre-opening preview/interview article' };
  assert.equal(isStaleCvPromotedWrongShow(f, false), false);
});

test('isStaleCvPromotedWrongShow: DOES fire when wrongShowReason is the CV-promoted prefix rebuild-all-reviews.js itself writes', () => {
  const f = { ...GIRL_INTERRUPTED_TB_STUB, wrongShowReason: 'CV-promoted: This is a preview about the show, not a review.' };
  assert.equal(isStaleCvPromotedWrongShow(f, false), true);
});

test('isStaleCvPromotedWrongShow: DOES fire when wrongShowReason is the film/TV CV-promoted prefix', () => {
  const f = { ...GIRL_INTERRUPTED_TB_STUB, wrongShowReason: 'CV-promoted (film/TV): This reviews the film adaptation, not the stage production.' };
  assert.equal(isStaleCvPromotedWrongShow(f, false), true);
});

test('isStaleCvPromotedWrongShow: does NOT fire on the wrongShowReason-fallback promotion path (contentVerificationPromoted "...fallback (stale cv)" with pre-existing non-CV reason text) — deliberately left for the slower audit/manual path', () => {
  const f = {
    ...GIRL_INTERRUPTED_TB_STUB,
    contentVerificationPromoted: 'rebuild: promoted via wrongShowReason fallback (stale cv)',
    wrongShowReason: 'Collector LLM: not a review (feature, confidence: high) — descriptive feature article',
  };
  assert.equal(isStaleCvPromotedWrongShow(f, false), false);
});

test('computeCvIsStale: false when no contentVerification', () => {
  assert.equal(computeCvIsStale({}), false);
});

test('computeCvIsStale: true when fullText was fetched after the CV verdict', () => {
  const f = {
    textFetchedAt: '2026-06-06T00:00:00.000Z',
    contentVerification: { verifiedAt: '2026-06-05T23:55:34.160Z' },
  };
  assert.equal(computeCvIsStale(f), true);
});

test('computeCvIsStale: false when the CV verdict postdates the fetch', () => {
  const f = {
    textFetchedAt: '2026-06-05T23:55:33.406Z',
    contentVerification: { verifiedAt: '2026-06-05T23:55:34.160Z' },
  };
  assert.equal(computeCvIsStale(f), false);
});

// BRO-8135: same-hash re-fetch is not stale; the stale-CV wrongShowReason fallback must not re-exclude.
const { contentHash: cvHash8135 } = require('./content-verifier');
const TXT8135 = 'A'.repeat(3000);
const mk8135 = (over = {}, cv = {}) => ({
  fullText: TXT8135,
  textFetchedAt: '2026-06-06T00:00:00.000Z',
  wrongShowReason: 'Collector LLM: wrong show, different production',
  contentVerification: { verifiedAt: '2026-06-05T00:00:00.000Z', contentHash: cvHash8135(TXT8135), wrongArticle: false, isValid: true, ...cv },
  ...over,
});

test('BRO-8135 fallback predicate: fresh clean CV on same text does not re-exclude', () => {
  assert.equal(shouldPromoteViaStaleCvReasonFallback(mk8135()), false);
});
test('BRO-8135 fallback predicate: genuinely stale CV (changed text) still promotes', () => {
  assert.equal(shouldPromoteViaStaleCvReasonFallback(mk8135({ fullText: 'B'.repeat(3000) })), true);
  assert.equal(shouldPromoteViaStaleCvReasonFallback(mk8135({ fullText: 'B'.repeat(3000), wrongShow: true })), false);
  assert.equal(shouldPromoteViaStaleCvReasonFallback(mk8135({ fullText: 'B'.repeat(3000), wrongShowReason: 'fine' })), false);
});

test('BRO-8135 fallback predicate: a CV that flagged wrongArticle/wrongProduction/film-TV never exempts the old reason', () => {
  for (const cv of [{ wrongArticle: true }, { wrongProduction: true }, { isFilmTv: true }, { isValid: false }]) {
    assert.equal(shouldPromoteViaStaleCvReasonFallback(mk8135({}, cv)), true, JSON.stringify(cv));
  }
});
test('BRO-8135 fallback predicate: no contentHash or empty fullText cannot prove sameness, so the reason still promotes', () => {
  assert.equal(shouldPromoteViaStaleCvReasonFallback(mk8135({}, { contentHash: undefined })), true);
  assert.equal(shouldPromoteViaStaleCvReasonFallback(mk8135({ fullText: '' })), true);
});
test('BRO-8135 computeCvIsStale stays timestamp-based for every other caller (same hash is still stale by timestamp)', () => {
  assert.equal(computeCvIsStale(mk8135()), true);
});



/* ──────────────────────────────────────────────────────────────────────────
 * isReviewContentTrustworthy (task #1553) — extracted from rebuild-all-
 * reviews.js's BRO-133 region-backfill evidence collector.
 * ────────────────────────────────────────────────────────────────────────── */

test('isReviewContentTrustworthy: wrongProduction:true → false (unconditional exclusion)', () => {
  assert.equal(isReviewContentTrustworthy(GRACE_STALE_WRONGPROD), false);
});

test('isReviewContentTrustworthy: wrongShow:true → false', () => {
  assert.equal(isReviewContentTrustworthy({ outletId: 'nytimes', fullText: 'real review', wrongShow: true }), false);
});

test('isReviewContentTrustworthy: fabricatedEntry:true → false', () => {
  assert.equal(isReviewContentTrustworthy({ outletId: 'nytimes', fullText: 'real review', fabricatedEntry: true }), false);
});

test('isReviewContentTrustworthy: isRoundupArticle:true → false', () => {
  assert.equal(isReviewContentTrustworthy({ outletId: 'nytimes', fullText: 'real review', isRoundupArticle: true }), false);
});

test('isReviewContentTrustworthy: clean file with none of the flags → true', () => {
  assert.equal(isReviewContentTrustworthy({ outletId: 'nytimes', fullText: 'real review' }), true);
});

test('isReviewContentTrustworthy: falsy data → false', () => {
  assert.equal(isReviewContentTrustworthy(null), false);
  assert.equal(isReviewContentTrustworthy(undefined), false);
});

/* ──────────────────────────────────────────────────────────────────────────
 * Top-level wrongProduction gate honors wrongProductionAutoCleared (BRO-167,
 * task #1017 follow-up).
 *
 * Task #1017 taught 3 downstream explainExclusion gates (contentTier===
 * 'invalid', rejectedAt, incompleteReason='wrong_content') to recognize the
 * wrongProductionAutoCleared self-heal stamp via the freshness-bounded
 * isFreshWpAutoCleared helper. But explainExclusion's FIRST check — the
 * generic `if (data.wrongProduction === true)` gate — was a 4th, earlier
 * copy of the same wpCleared pattern that neither #1017 fix commit touched.
 * Since it runs before the 3 fixed gates, a file with a fresh auto-clear
 * stamp was excluded right here and never reached them. A corpus scan
 * confirmed this live: 12 files with a <=7-day-old wrongProductionAutoClearedAt
 * stamp were still excluded with reason==='wrongProduction'.
 *
 * Freshness stamps are relative to run time (see daysAgoISO note in
 * tests/unit/review-guards.test.mjs) — AUTO_CLEAR_FRESH_DAYS is a rolling
 * 7-day window against Date.now(), so a hardcoded date would silently expire.
 * ────────────────────────────────────────────────────────────────────────── */
const daysAgoISO = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);

test('top-level wrongProduction gate: wrongProduction:true with no clear flag → excluded', () => {
  const data = { outletId: 'nytimes', fullText: 'real review', wrongProduction: true };
  assert.equal(isIncludableForRebuild(data), false);
});

test('top-level wrongProduction gate: wrongProduction:true + fresh wrongProductionAutoCleared → includable', () => {
  const data = {
    outletId: 'nytimes',
    fullText: 'real review',
    wrongProduction: true,
    wrongProductionAutoCleared: "rebuild: registry region 'london' outlet on London show",
    wrongProductionAutoClearedAt: daysAgoISO(1),
  };
  assert.equal(isIncludableForRebuild(data), true);
});

test('top-level wrongProduction gate: wrongProduction:true + STALE (>7d) wrongProductionAutoCleared → still excluded', () => {
  const data = {
    outletId: 'nytimes',
    fullText: 'real review',
    wrongProduction: true,
    wrongProductionAutoCleared: "rebuild: registry region 'london' outlet on London show",
    wrongProductionAutoClearedAt: daysAgoISO(365),
  };
  assert.equal(isIncludableForRebuild(data), false);
});

test('top-level wrongProduction gate: wrongProduction:true + wrongProductionAutoCleared with NO timestamp → still excluded', () => {
  const data = {
    outletId: 'nytimes',
    fullText: 'real review',
    wrongProduction: true,
    wrongProductionAutoCleared: "rebuild: registry region 'london' outlet on London show",
  };
  assert.equal(isIncludableForRebuild(data), false);
});

test('top-level wrongProduction gate: wrongProduction:true + wrongProductionManualClear:true → includable (existing 3-flag clear still works)', () => {
  const data = {
    outletId: 'nytimes',
    fullText: 'real review',
    wrongProduction: true,
    wrongProductionManualClear: true,
  };
  assert.equal(isIncludableForRebuild(data), true);
});

test('isNonReviewDemotedByFreshCV: manual (not a review) flag is never demoted by a fresh high-confidence CV (BRO-3415)', () => {
  const data = {
    isNonReview: true,
    isNonReviewReason: 'manual (not a review): forum thread',
    manualReviewedBy: 'monitor',
    contentVerification: { articleType: 'review', articleTypeConfidence: 'high', verifiedAt: '2026-09-15T17:00:00Z' },
  };
  assert.equal(isNonReviewDemotedByFreshCV(data), false);
  const classifierSet = { ...data, isNonReviewReason: 'classifier: roundup' };
  delete classifierSet.manualReviewedBy;
  assert.equal(isNonReviewDemotedByFreshCV(classifierSet), true);
});

test('isNonReviewDemotedByFreshCV: manual provenance fields alone protect the flag, whatever the reason text (BRO-3415)', () => {
  const cv = { articleType: 'review', articleTypeConfidence: 'high', verifiedAt: '2026-09-15T17:00:00Z' };
  for (const prov of [{ manualReviewedBy: 'monitor' }, { manualNonReviewSet: true }, { manualNonReviewBy: 'tom' }]) {
    const data = { isNonReview: true, isNonReviewReason: 'Forum thread, not a review', contentVerification: cv, ...prov };
    assert.equal(isNonReviewDemotedByFreshCV(data), false, JSON.stringify(prov));
  }
});

// BRO-5238: a human wrong-production clear must override a 'wrong_production'
// rejectionReason, matching isRejectedAtExclusion's rejectedAtHumanCleared check.
test('isRejectedByReasonExclusion: human wrong-production clear overrides wrong_production rejection (BRO-5238)', () => {
  const { isRejectedByReasonExclusion, isRejectedAtExclusion } = require('./review-guards.js');
  const rejected = {
    outletId: 'theupcoming',
    rejectionReason: 'wrong_production',
    rejectedAt: '2026-09-01T00:00:00Z',
    rejectedBy: 'ensemble-scoreability-check',
  };
  assert.equal(isRejectedByReasonExclusion(rejected), true, 'uncleared wrong_production stays excluded');
  for (const clear of [
    { wrongProductionManualClear: true },
    { wrongProductionOverride: true },
    { humanReviewedWrongProduction: false },
  ]) {
    const d = { ...rejected, wrongProduction: false, ...clear };
    assert.equal(isRejectedByReasonExclusion(d), false, JSON.stringify(clear));
    assert.equal(isRejectedAtExclusion(d), false, `rejectedAt sibling agrees: ${JSON.stringify(clear)}`);
  }
  // The clear is scoped to wrong_production: it does not lift other verdicts.
  for (const reason of ['garbage_text', 'not_a_review', 'wrong_show']) {
    assert.equal(isRejectedByReasonExclusion({ rejectionReason: reason, wrongProductionManualClear: true }), true, reason);
  }
  // A non-true flag value is not a clear.
  assert.equal(isRejectedByReasonExclusion({ ...rejected, wrongProductionManualClear: 'yes' }), true);
});

/* BRO-7331: stale CV-promoted isNonReview that outlived a url-correction refetch.
 * Fixture mirrors BRO-7326 frankie dailybeast--tim-teeman (synthetic filler body, no review text).
 * The scorer skips flagged files, so the "independent ensemble score" the CV-promoted branch wants
 * can never arrive; a corrected-url refetch re-verified as a review has to release the flag itself. */
const { contentHash: cvContentHash } = require('./content-verifier.js');
const BRO7331_BODY = Array.from({ length: 400 }, (_, i) => `word${i}`).join(' ');
function bro7331Fixture(over = {}) {
  return {
    showId: 'frankie-and-johnny-in-the-clair-de-lune-2019',
    outletId: 'dailybeast',
    url: 'https://example.com/frankie-review',
    urlCorrectedFrom: 'https://example.com/frankie-review?via=twitter_page',
    fullText: BRO7331_BODY,
    contentTier: 'complete',
    textFetchedAt: '2026-11-10T10:00:00.000Z',
    isNonReview: true,
    isNonReviewReason: 'CV-promoted (not a review): This is a preview excerpt of the old page.',
    contentVerificationPromoted: 'rebuild: promoted from contentVerification (llm:claude-haiku, high)',
    contentVerification: {
      isValid: true, articleType: 'review', articleTypeConfidence: 'high', confidence: 'high',
      wrongArticle: false, wrongProduction: false, isFilmTv: false,
      verifiedAt: '2026-11-10T10:00:05.000Z', contentHash: cvContentHash(BRO7331_BODY),
    },
    ...over,
  };
}

test('BRO-7331: corrected-url refetch re-verified as a review releases a CV-promoted isNonReview and the scorer can score it', () => {
  const d = bro7331Fixture();
  assert.equal(isNonReviewDemotedByFreshCV(d, { forScoring: true }), true);
  assert.equal(isIncludableForRebuild(d, undefined, undefined, { forScoring: true }), true);
  // Rebuild keeps excluding it until the scorer has read the corrected page (no score, or only an older low-confidence one).
  assert.equal(isNonReviewDemotedByFreshCV(d), false);
  const oldScore = { score: 89, confidence: 'low' };
  assert.equal(isNonReviewDemotedByFreshCV(bro7331Fixture({ llmScore: oldScore, assignedScore: 89, llmMetadata: { scoredAt: '2026-10-25T10:00:00.000Z' } })), false);
  // Once the ensemble scores the corrected page with confidence, it counts for rebuild too.
  assert.equal(isNonReviewDemotedByFreshCV(bro7331Fixture({ llmScore: { score: 80, confidence: 'high' }, llmMetadata: { scoredAt: '2026-11-11T10:00:00.000Z' } })), true);
});

test('BRO-7331: previousUrl alone records the correction when urlCorrectedFrom echoes the new url', () => {
  const d = bro7331Fixture({ urlCorrectedFrom: 'https://example.com/frankie-review', previousUrl: 'https://example.com/old-listing' });
  assert.equal(isNonReviewDemotedByFreshCV(d, { forScoring: true }), true);
});

test('BRO-7331: safeguards keep a real non-review excluded', () => {
  const guards = {
    'no recorded url correction': { urlCorrectedFrom: undefined },
    'correction field only echoes the current url': { urlCorrectedFrom: 'https://example.com/frankie-review' },
    'body under 300 words': { fullText: 'short body', contentVerification: { ...bro7331Fixture().contentVerification, contentHash: cvContentHash('short body') } },
    'CV describes a different body (hash mismatch)': { contentVerification: { ...bro7331Fixture().contentVerification, contentHash: 'deadbeef' } },
    'CV clean verdict was refused by a clear guard': { contentVerification: { ...bro7331Fixture().contentVerification, clearRefusal: { codes: ['same-url-collision'] } } },
    'CV says wrong production': { contentVerification: { ...bro7331Fixture().contentVerification, wrongProduction: true } },
    'CV says film/tv': { contentVerification: { ...bro7331Fixture().contentVerification, isFilmTv: true } },
    'CV low confidence': { contentVerification: { ...bro7331Fixture().contentVerification, articleTypeConfidence: 'low', confidence: 'low' } },
    'CV older than the fetch': { textFetchedAt: '2026-11-10T10:01:00.000Z' },
    'live wrongShow flag': { wrongShow: true },
    'body parked in wrongFullText, no live text': { fullText: '', wrongFullText: BRO7331_BODY },
    'human-set flag': { isNonReviewReason: 'manual (not a review): forum thread' },
    'classifier-set flag with no CV-promoted provenance still needs its own proof': { isNonReviewReason: 'gemini: not a review', classifiedAt: '2026-11-10T11:00:00.000Z' },
  };
  for (const [why, over] of Object.entries(guards)) {
    assert.equal(isNonReviewDemotedByFreshCV(bro7331Fixture(over), { forScoring: true }), false, why);
  }
});

test('BRO-7331: a pending refetch or text older than the url rewrite is still the old page, never released', () => {
  assert.equal(isNonReviewDemotedByFreshCV(bro7331Fixture({ needsRefetch: true }), { forScoring: true }), false);
  assert.equal(isNonReviewDemotedByFreshCV(bro7331Fixture({ urlUpdatedAt: '2026-11-10T12:00:00.000Z' }), { forScoring: true }), false);
  assert.equal(isNonReviewDemotedByFreshCV(bro7331Fixture({ rejectedAt: '2026-11-10T09:00:00.000Z' }), { forScoring: true }), false);
});

test('BRO-7331: a not_a_review stamped before the correction no longer excludes a released file, a consensus one still does', () => {
  const { isRejectedByReasonExclusion } = require('./review-guards.js');
  assert.equal(isRejectedByReasonExclusion(bro7331Fixture({ rejectionReason: 'not_a_review' }), { forScoring: true }), false);
  assert.equal(isRejectedByReasonExclusion(bro7331Fixture({ rejectionReason: 'not_a_review', rejectedBy: 'ensemble-scoreability-check', rejectionAgreeCount: 2 }), { forScoring: true }), true);
  // Helper alone must not release a non-review typed CV (the exclusion path ANDs it with other demotion routes).
  const { isUrlCorrectedReverifiedReview } = require('./review-guards.js');
  const cv = bro7331Fixture().contentVerification;
  assert.equal(isUrlCorrectedReverifiedReview(bro7331Fixture({ contentVerification: { ...cv, articleType: 'news' } })), false);
  assert.equal(isUrlCorrectedReverifiedReview(bro7331Fixture({ contentVerification: { ...cv, articleTypeConfidence: 'low', confidence: 'low' } })), false);
});

test('BRO-7331 round 2: a stale low-confidence score older than the corrected-url CV is re-queued once, never after a fresh score', () => {
  const { isUrlCorrectedAwaitingFreshScore } = require('./review-guards.js');
  const { unscoredSkipReason, UNSCORED_SKIP } = require('./scoring-queue-counts.js');
  const stale = { llmScore: { score: 89, confidence: 'low' }, assignedScore: 89, llmMetadata: { scoredAt: '2026-10-25T10:00:00.000Z' } };
  const d = bro7331Fixture(stale);
  assert.equal(isUrlCorrectedAwaitingFreshScore(d), true);
  assert.notEqual(unscoredSkipReason(d, {}), UNSCORED_SKIP.ALREADY_SCORED);
  // After the rescore (any confidence) scoredAt >= verifiedAt: no re-queue loop.
  const rescored = bro7331Fixture({ llmScore: { score: 70, confidence: 'low' }, llmMetadata: { scoredAt: '2026-11-11T10:00:00.000Z' } });
  assert.equal(isUrlCorrectedAwaitingFreshScore(rescored), false);
  assert.equal(unscoredSkipReason(rescored, {}), UNSCORED_SKIP.ALREADY_SCORED);
  // High-confidence ensemble score since the CV: done.
  assert.equal(isUrlCorrectedAwaitingFreshScore(bro7331Fixture({ llmScore: { score: 80, confidence: 'high' }, llmMetadata: { scoredAt: '2026-11-11T10:00:00.000Z' } })), false);
  // No url correction, no llmScore, or CV unsafe: ordinary already-scored behaviour.
  assert.equal(isUrlCorrectedAwaitingFreshScore(bro7331Fixture({ ...stale, urlCorrectedFrom: undefined })), false);
  assert.equal(isUrlCorrectedAwaitingFreshScore(bro7331Fixture()), false);
  const cv = bro7331Fixture().contentVerification;
  assert.equal(isUrlCorrectedAwaitingFreshScore(bro7331Fixture({ ...stale, contentVerification: { ...cv, articleType: 'news' } })), false);
  assert.equal(unscoredSkipReason(bro7331Fixture({ ...stale, urlCorrectedFrom: undefined }), {}), UNSCORED_SKIP.ALREADY_SCORED);
});

test('BRO-7331 round 2: the re-queue is limited to CV-promoted isNonReview files (no mass rescore of ordinary reviews)', () => {
  const { isUrlCorrectedAwaitingFreshScore } = require('./review-guards.js');
  const stale = { llmScore: { score: 89, confidence: 'low' }, llmMetadata: { scoredAt: '2026-10-25T10:00:00.000Z' } };
  assert.equal(isUrlCorrectedAwaitingFreshScore(bro7331Fixture(stale)), true);
  assert.equal(isUrlCorrectedAwaitingFreshScore(bro7331Fixture({ ...stale, isNonReview: false })), false);
  assert.equal(isUrlCorrectedAwaitingFreshScore(bro7331Fixture({ ...stale, isNonReview: undefined, contentVerificationPromoted: undefined })), false);
  assert.equal(isUrlCorrectedAwaitingFreshScore(bro7331Fixture({ ...stale, _locked: true })), false);
  assert.equal(isUrlCorrectedAwaitingFreshScore(bro7331Fixture({ ...stale, humanReviewScore: 80 })), false);
});

test('BRO-7331 round 3: a fresh low-confidence ensemble score on the corrected page releases the CV-promoted exclusion for rebuild', () => {
  const fresh = { llmScore: { score: 89, confidence: 'low' }, ensembleData: { claudeScore: 91, modelAgreement: 'All 3 models agree: Rave' }, llmMetadata: { scoredAt: '2026-11-11T02:28:02.120Z' } };
  assert.equal(isNonReviewDemotedByFreshCV(bro7331Fixture(fresh)), true);
  // Older than the CV, or no ensemble data: still held back from rebuild.
  assert.equal(isNonReviewDemotedByFreshCV(bro7331Fixture({ ...fresh, llmMetadata: { scoredAt: '2026-10-25T10:00:00.000Z' } })), false);
  assert.equal(isNonReviewDemotedByFreshCV(bro7331Fixture({ ...fresh, ensembleData: undefined })), false);
  // Safeguards still win: no url correction keeps it excluded.
  assert.equal(isNonReviewDemotedByFreshCV(bro7331Fixture({ ...fresh, urlCorrectedFrom: undefined })), false);
});

test('CV non-review promotion distinguishes excerpt scores from body scores', () => {
  const { cvWrongArticlePromotion } = require('./review-guards.js');
  const cv = { wrongArticle: true, wrongProduction: false, confidence: 'high', articleTypeConfidence: 'high', isValid: false, articleType: 'news', reasoning: 'A closing announcement, not a review.' };
  const data = {
    fullText: 'A closing announcement with no review.',
    dtliExcerpt: 'The production is lively and thoroughly enjoyable.',
    llmScore: { score: 75, confidence: 'high', keyPhrases: [{ quote: 'The production is lively and thoroughly enjoyable.' }] },
    llmMetadata: { textSource: { type: 'excerpt' } },
  };
  assert.equal(cvWrongArticlePromotion(data, cv), 'nonReview');
  assert.equal(cvWrongArticlePromotion({ ...data, llmMetadata: { textSource: { type: 'fullText' } } }, cv), 'advisory');
  assert.equal(cvWrongArticlePromotion({ ...data, llmMetadata: {} }, cv), 'nonReview');
  assert.equal(cvWrongArticlePromotion({ ...data, fullText: data.dtliExcerpt, llmMetadata: {} }, cv), 'advisory');
  assert.equal(cvWrongArticlePromotion({ ...data, fullText: '' }, cv), 'advisory');
  assert.equal(cvWrongArticlePromotion(data, { ...cv, wrongProduction: true }), 'advisory');
  assert.equal(cvWrongArticlePromotion(data, { ...cv, articleType: 'preview' }), 'advisory');
  assert.equal(cvWrongArticlePromotion({ ...data, llmMetadata: {}, llmScore: { ...data.llmScore, keyPhrases: [null] } }, cv), 'advisory');
});

test('BRO-8581: CV non-review verdict on truncated input is non-conclusive; excerpt score lift broadens for complete bodies', () => {
  const { cvWrongArticlePromotion, cvVerdictInputTruncated } = require('./review-guards.js');
  const base = {
    fullText: 'A feature about the cast and plot of the show. It describes the staging at length.',
    dtliExcerpt: 'The production is lively and thoroughly enjoyable.',
    llmScore: { score: 75, confidence: 'high', keyPhrases: [{ quote: 'The production is lively and thoroughly enjoyable.' }] },
    llmMetadata: { textSource: { type: 'excerpt' } },
  };
  const cv = { wrongArticle: true, wrongProduction: false, confidence: 'high', articleTypeConfidence: 'high', isValid: false, articleType: 'feature', reasoning: 'A feature, not a review.' };
  // Complete body, verdict not on cut-off text: excerpt score no longer vetoes (any articleType).
  assert.equal(cvWrongArticlePromotion(base, cv), 'nonReview');
  // Verdict formed on cut-off text (Come From Away / Oh Mary shape): stays advisory.
  const trunc = { ...cv, truncated: true, issues: ['Text is truncated mid-sentence'] };
  assert.equal(cvWrongArticlePromotion(base, trunc), 'advisory');
  assert.equal(cvWrongArticlePromotion(base, { ...cv, truncatedFetch: true }), 'advisory');
  assert.equal(cvWrongArticlePromotion({ ...base, contentTier: 'truncated' }, cv), 'advisory');
  assert.equal(cvWrongArticlePromotion({ ...base, fullText: base.fullText.replace(/\.$/, ' and the') }, cv), 'advisory');
  // The existing news/closing carve-out also respects truncation.
  const closing = { ...cv, articleType: 'news', reasoning: 'A closing announcement.' };
  assert.equal(cvWrongArticlePromotion(base, closing), 'nonReview');
  assert.equal(cvWrongArticlePromotion(base, { ...closing, truncated: true, reasoning: 'A closing announcement; text cut off.' }), 'advisory');
  // Truncation evidence counts on its own (Boolean alone, prose alone); weak type confidence keeps the veto.
  assert.equal(cvWrongArticlePromotion(base, { ...cv, truncated: true }), 'advisory');
  assert.equal(cvWrongArticlePromotion(base, { ...cv, issues: ['Only the opening paragraph is present'] }), 'advisory');
  assert.equal(cvWrongArticlePromotion(base, { ...cv, articleTypeConfidence: 'low' }), 'advisory');
  // A verdict whose articleType is still 'review' (outlet/critic mismatch) keeps the veto.
  assert.equal(cvWrongArticlePromotion(base, { ...cv, articleType: 'review' }), 'advisory');
  // wrongShow family is not broadened.
  assert.equal(cvWrongArticlePromotion(base, { ...cv, wrongProduction: true }), 'advisory');
  assert.equal(cvVerdictInputTruncated(cv, base), false);
  assert.equal(cvVerdictInputTruncated(trunc, base), true);
});
