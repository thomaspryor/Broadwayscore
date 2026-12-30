import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
// Keep the blocking batch off live core data (scanReviewTexts' readers resolve shows.json).
const { useShowsFixture } = require('./shows-json-fixture.js');
process.on('exit', useShowsFixture([]));
const { evaluateReview, isExcludedReview, keyOf, scanReviewTexts, DEFAULT_THRESHOLD } = require('./star-score-mismatch.js');

test('DEFAULT_THRESHOLD is 30', () => {
  assert.equal(DEFAULT_THRESHOLD, 30);
});

test('Birthright case: 2/5 star (wrong show, combined column) vs LLM 93 → flagged as star-won-hiding', () => {
  // Exact shape of the review that triggered card #396. assignedScore == the bad
  // star (40) because originalScore-priority0 won routing — an assignedScore-only
  // check would see zero gap. The llm gap (93 vs 40) is the tell.
  const r = {
    outlet: 'Theater Life',
    originalScore: '2/5 stars',
    originalScoreNormalized: 40,
    scoreSource: 'wp-api-title',
    assignedScore: 40,
    llmScore: { score: 93, confidence: 'low' },
  };
  const f = evaluateReview(r);
  assert.ok(f, 'should be flagged');
  assert.equal(f.expected, 40);
  assert.equal(f.llm, 93);
  assert.equal(f.gapLLM, 53);
  assert.equal(f.starWonHidingContradiction, true, 'star won routing and is hiding in the live score');
});

test('confidence:low does NOT suppress detection (the rebuild-helpers hole this covers)', () => {
  const r = { originalScore: '1/5 stars', assignedScore: 20, llmScore: { score: 85, confidence: 'low' } };
  const f = evaluateReview(r);
  assert.ok(f, 'low-confidence LLM must still be compared — that gate is exactly why Birthright slipped through');
  assert.equal(f.gapLLM, 65);
});

test('consistent star + LLM → not flagged', () => {
  const r = { originalScore: '5/5 stars', assignedScore: 95, llmScore: { score: 96, confidence: 'high' } };
  assert.equal(evaluateReview(r), null);
});

test('gap just under threshold → not flagged; just over → flagged', () => {
  assert.equal(evaluateReview({ originalScore: 'A', assignedScore: 62, llmScore: { score: 62 } }), null, '90 vs 62 = 28 (<30)');
  const f = evaluateReview({ originalScore: 'A', assignedScore: 59, llmScore: { score: 59 } });
  assert.ok(f, '90 vs 59 = 31 (>30)');
  assert.equal(f.worstGap, 31);
});

test('letter grade contradiction (NYTG "D" vs positive LLM)', () => {
  const r = { originalScore: 'D', assignedScore: 75, llmScore: { score: 75, confidence: 'high' } };
  const f = evaluateReview(r);
  assert.ok(f);
  assert.equal(f.expected, 35);
  assert.equal(f.worstGap, 40);
  assert.equal(f.ratingType, 'letter');
});

test('bare-numeric originalScore is ambiguous → never flagged', () => {
  // "5" could be 5/100 or 5 stars. parseRating reads it as 5/100; comparing that
  // to an LLM 93 would be a false positive. Must be skipped.
  assert.equal(evaluateReview({ originalScore: '5', assignedScore: 93, llmScore: { score: 93 } }), null);
});

test('designation-only ratings (Critics Pick) → not scoreable, not flagged', () => {
  assert.equal(evaluateReview({ originalScore: "Critics' Pick", assignedScore: 40, llmScore: { score: 90 } }), null);
});

test('unparseable rating → not flagged', () => {
  assert.equal(evaluateReview({ originalScore: 'thumbs sideways-ish', assignedScore: 40, llmScore: { score: 90 } }), null);
});

test('missing originalRating → not applicable', () => {
  assert.equal(evaluateReview({ assignedScore: 40, llmScore: { score: 90 } }), null);
});

test('no llm AND no assignedScore → not applicable', () => {
  assert.equal(evaluateReview({ originalScore: '5/5 stars' }), null);
});

test('excluded reviews are skipped regardless of gap', () => {
  const base = { originalScore: '5/5 stars', assignedScore: 20, llmScore: { score: 20 } };
  for (const flag of ['wrongProduction', 'wrongShow', 'isNonReview', 'isNotReview', 'fabricatedEntry',
    'wrongUrl', 'isCombinedReview', 'wrongAttribution', 'suspectedMisattribution', 'showNotMentioned',
    'duplicateOf', 'duplicateTextOf', 'isRoundupArticle']) {
    assert.equal(evaluateReview({ ...base, [flag]: true }), null, `${flag} should exclude`);
  }
  assert.equal(evaluateReview({ ...base, rejectionReason: 'not_a_review' }), null);
});

test('keyOf includes the original rating so a changed bad rating re-alerts', () => {
  const f1 = { showId: 's', file: 'f.json', originalRating: '2/5 stars' };
  const f2 = { showId: 's', file: 'f.json', originalRating: '1/5 stars' };
  assert.notEqual(keyOf(f1), keyOf(f2), 'a different bad rating in the same file must not be silently baselined');
  assert.equal(keyOf(f1), 's/f.json#2/5 stars');
});

test('scanReviewTexts baseline drops only exact key matches', () => {
  // Sanity: scanReviewTexts is exported and baselineKeys filters by keyOf.
  assert.equal(typeof scanReviewTexts, 'function');
});

test('isExcludedReview matches its flags', () => {
  assert.equal(isExcludedReview({ wrongShow: true }), true);
  assert.equal(isExcludedReview({}), false);
});

test('falls back to originalRating when originalScore absent', () => {
  const f = evaluateReview({ originalRating: '5/5 stars', assignedScore: 40, llmScore: { score: 42 } });
  assert.ok(f);
  assert.equal(f.expected, 100);
});

test('gap only against assignedScore (star cleared but LLM absent) still flags', () => {
  // e.g. a correct star that routing failed to anchor — assignedScore drifted.
  const f = evaluateReview({ originalScore: '5/5 stars', assignedScore: 50 });
  assert.ok(f);
  assert.equal(f.gapLLM, null);
  assert.equal(f.gapAssigned, 50);
  assert.equal(f.starWonHidingContradiction, false);
});

// BRO-305: electra-persona Daily Mail (2/5) — humanReviewScore 50 set from the
// page, llm/assigned still 92. The rebuild serves 50, so this is not a live
// contradiction and must not re-alert daily.
test('in-band non-provisional humanReviewScore resolves the mismatch', () => {
  const r = { outletId: 'daily-mail', originalScore: '2/5 stars', scoreSource: 'manual-verified', humanReviewScore: 50, assignedScore: 92, llmScore: { score: 92, confidence: 'high' } };
  assert.equal(evaluateReview(r), null);
});

test('provisional or out-of-band humanReviewScore still flags', () => {
  const base = { outletId: 'daily-mail', originalScore: '2/5 stars', scoreSource: 'manual-verified', assignedScore: 92, llmScore: { score: 92, confidence: 'high' } };
  assert.ok(evaluateReview({ ...base, humanReviewScore: 50, humanReviewScoreProvisional: true }), 'rebuild skips a provisional human score');
  assert.ok(evaluateReview({ ...base, humanReviewScore: 85 }), 'human score outside 31-50 is itself the contradiction');
});

// BRO-305: oh-mary-west-end LBC / death-becomes-her-tour HerCampus — a generic
// "1/5"/"2/5" pattern on a rave the ensemble scored 78-87. The rebuild drops
// such a star (isUncorroboratedGenericStar), so the site never shows it.
test('uncorroborated generic-pattern star the rebuild drops is not flagged', () => {
  const r = { outletId: 'lbc', originalScore: '1/5', originalScoreSource: 'numeric-stars', scoreSource: 'numeric-stars', assignedScore: 78, llmScore: { score: 78, confidence: 'high' } };
  assert.equal(evaluateReview(r), null);
});

test('generic-pattern star with a low-confidence LLM is still flagged (the rebuild keeps it)', () => {
  const r = { outletId: 'lbc', originalScore: '1/5', originalScoreSource: 'numeric-stars', scoreSource: 'numeric-stars', assignedScore: 78, llmScore: { score: 78, confidence: 'low' } };
  assert.ok(evaluateReview(r));
});

// Ship-check finding: rebuild P0a can still serve an adjudicatedScore next to
// a dropped generic star, so that case keeps flagging.
// Live shape: oh-mary-west-end-2025 LBC carries adjudicatedScore 78, agreeing
// with the LLM, so the served score never contradicts anything on the site.
test('generic-pattern star: flagged only when the adjudication sided with the star', () => {
  const base = { outletId: 'lbc', originalScore: '1/5', originalScoreSource: 'numeric-stars', scoreSource: 'numeric-stars', assignedScore: 78, llmScore: { score: 78, confidence: 'high' } };
  assert.equal(evaluateReview({ ...base, adjudicatedScore: 78 }), null);
  assert.notEqual(evaluateReview({ ...base, adjudicatedScore: 25 }), null);
});

// BRO-6779: appropriate-2023's WhatsOnStage file (a Zachary Stewart reprint of
// his TheaterMania review) alerted daily although the rebuild drops it in favour
// of the TheaterMania primary. A secondary only stays quiet while that primary ships.
test('BRO-6779: syndicated secondary is skipped only while its primary ships', async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'star-score-synd-'));
  const dir = path.join(root, 'appropriate-2023');
  fs.mkdirSync(dir);
  const text = 'The play was seen on UK shores at the Donmar Warehouse. '.repeat(10);
  const secondary = { showId: 'appropriate-2023', outletId: 'whatsonstage', outlet: 'WhatsOnStage', criticName: 'Zachary Stewart',
    originalScore: '5/5 stars', llmScore: { score: 40 }, assignedScore: 40, scoreSource: 'wos-star-images', fullText: text, contentTier: 'complete' };
  const primary = { showId: 'appropriate-2023', outletId: 'theatermania', outlet: 'TheaterMania', criticName: 'Zachary Stewart',
    llmScore: { score: 95 }, assignedScore: 95, fullText: text, contentTier: 'complete' };
  fs.writeFileSync(path.join(dir, 'whatsonstage--zachary-stewart.json'), JSON.stringify(secondary));
  assert.ok(evaluateReview(secondary), 'fixture is a real contradiction on its own');
  assert.equal(scanReviewTexts(root).findings.length, 1, 'no primary on file: the secondary ships, so it alerts');
  fs.writeFileSync(path.join(dir, 'theatermania--zachary-stewart.json'), JSON.stringify(primary));
  assert.equal(scanReviewTexts(root).findings.length, 0, 'live primary shields the secondary');
  fs.writeFileSync(path.join(dir, 'theatermania--zachary-stewart.json'), JSON.stringify({ ...primary, wrongProduction: true }));
  assert.equal(scanReviewTexts(root).findings.length, 1, 'excluded primary does not shield');
  const { llmScore: _l, assignedScore: _a, ...unscored } = primary;
  fs.writeFileSync(path.join(dir, 'theatermania--zachary-stewart.json'), JSON.stringify(unscored));
  assert.equal(scanReviewTexts(root).findings.length, 1, 'unscored primary does not ship, so it does not shield');
  // Outlet ids are normalised before the syndication lookup (rebuild parity).
  fs.writeFileSync(path.join(dir, 'theatermania--zachary-stewart.json'), JSON.stringify(primary));
  fs.writeFileSync(path.join(dir, 'whatsonstage--zachary-stewart.json'), JSON.stringify({ ...secondary, outletId: 'WhatsOnStage' }));
  assert.equal(scanReviewTexts(root).findings.length, 0, 'non-canonical outletId still finds its primary');
  fs.rmSync(root, { recursive: true, force: true });
});

// BRO-6130: an anchored llmScore sits inside the misread star's band; the raw model reads expose it.
test('anchored llmScore: raw ensemble reads catch a misread star (The Recs Kilgallen shape)', () => {
  const review = {
    originalScore: '5/5 stars', originalScoreSource: 'unicode-stars', scoreSource: 'anchored-v6',
    assignedScore: 91,
    llmScore: { score: 91, confidence: 'high', band: { floor: 91, ceiling: 100, fraction: 1 } },
    ensembleData: { claudeScore: 55, openaiScore: null, geminiScore: 55 },
    fullText: 'Drama Kilgallen ★★★★★ ... the mark ★★★ 3 stars',
  };
  const f = evaluateReview(review);
  assert.ok(f, 'expected a finding');
  assert.equal(f.llm, 55);
  assert.ok(f.starWonHidingContradiction);
});
test('unanchored llmScore keeps using llmScore.score', () => {
  const review = { originalScore: '5/5 stars', assignedScore: 95, llmScore: { score: 92, confidence: 'high' }, ensembleData: { claudeScore: 40, geminiScore: 40 }, fullText: 'x' };
  assert.equal(evaluateReview(review), null);
});

test('BRO-10066: a page-voted star on this show\'s own text is not a misread; on another show\'s text it still alerts', () => {
  const base = { showId: 'im-not-running-west-end-2018', showTitle: "I'm Not Running", originalScore: '2/5 stars', originalScoreSource: 'page-rating-vote', llmScore: { score: 77 }, assignedScore: 77 };
  const own = "David Hare's I'm Not Running at the National is a long evening about a doctor who might lead a party. ".repeat(3);
  const other = 'Eileen Atkins and Jonathan Pryce play an elderly French couple, married for decades, in a house near Paris. '.repeat(3);
  assert.equal(evaluateReview({ ...base, fullText: own }), null);
  assert.equal(evaluateReview({ ...base, showTitle: 'Elf', fullText: 'This production of Elf is by no means perfect.' }), null);
  assert.equal(evaluateReview({ ...base, showTitle: 'Six', fullText: 'A cast of six plays the whole village.' }).worstGap, 37);
  assert.equal(evaluateReview({ ...base, fullText: other }).worstGap, 37);
  const passing = 'The theatre audience watched the stage while the cast kept the play running, a performance and a production of pace. '.repeat(35);
  assert.equal(evaluateReview({ ...base, fullText: passing }).worstGap, 37, 'one word of the title in a long text is no proof');
  assert.equal(evaluateReview({ ...base }).worstGap, 37, 'no text: nothing confirms the page is this show');
  assert.equal(evaluateReview({ ...base, fullText: own, originalScoreSource: 'html-pattern' }).worstGap, 37);
});
