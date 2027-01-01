// BRO-7999 R3: the held-out review queue, plus the two classifier fixes it exposed.
// Requires the real functions (CLAUDE.md §15); fixtures are synthetic, never real review text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const { queueCandidate, humanRuled, hasScore, isRecentShow, sortQueue, QUEUE_RULES } = require('../../scripts/lib/held-out-queue.js');
const { heuristicClassify } = require('../../scripts/lib/non-review-patterns.js');
const { heuristicVerify } = require('../../scripts/lib/content-verifier.js');
const { decideHeldOutQueueAlert, KEYS } = require('../../scripts/lib/strict-audit-alerts.js');

const TODAY = new Date('2026-11-21T00:00:00Z');
const show = { id: 's', openingDate: '2026-11-03', cast: [{ name: 'Ann Lee' }, { name: 'Bob Ray' }, { name: 'Cy Doe' }] };
const base = () => ({ contentTier: 'complete', assignedScore: 70, fullText: 'Ann Lee and Bob Ray and Cy Doe shine.' });
const opts = (rule) => ({ today: TODAY, explain: () => rule });

test('queue: a complete, scored, cast-naming file held by a queue rule is a candidate', () => {
  const c = queueCandidate(base(), show, 'f.json', opts('cvWrongArticleHighConfidence'));
  assert.equal(c.rule, 'cvWrongArticleHighConfidence');
  assert.equal(c.signalCount, 3);
});

test('queue: wrongAttribution and includable files are out of scope', () => {
  assert.equal(queueCandidate(base(), show, 'f.json', opts('wrongAttribution')), null);
  assert.equal(queueCandidate(base(), show, 'f.json', opts(null)), null);
  assert.ok(!QUEUE_RULES.includes('wrongAttribution'));
});

test('queue: a person already ruled on it, so it is skipped', () => {
  for (const f of ['wrongProductionManualClear', 'wrongShowManualClear', 'wrongProductionOverride', 'allowCrossMarket', 'allowEarlyDate']) {
    assert.equal(queueCandidate({ ...base(), [f]: true }, show, 'f.json', opts('wrongShow')), null, f);
  }
  for (const f of ['rejectionReasoning', 'isNonReviewReason', 'wrongProductionReason', 'wrongShowReason']) {
    assert.equal(humanRuled({ [f]: 'manual: read it, stands' }), true, f);
    assert.equal(humanRuled({ [f]: 'CV-promoted (not a review): x' }), false, f);
  }
});

// BRO-10427: the classifier files every flagged review as 'invalid', so the flag itself kept it out of the vote.
test('queue: a wrong-production flag does not cost a full review its place in the vote', () => {
  const sentence = 'Ann Lee and Bob Ray and Cy Doe give the evening its heart, and the staging keeps the story clear from the first scene to the last. ';
  const flaggedReview = (over = {}) => ({
    contentTier: 'invalid', contentTierReason: 'Wrong production', wrongProduction: true, assignedScore: 66,
    publishDate: '2026-11-04', fullText: sentence.repeat(30), ...over,
  });
  const q = (d, s = show) => queueCandidate(d, s, 'f.json', opts('wrongProduction'));
  assert.equal(q(flaggedReview())?.signalCount, 3);
  assert.equal(q(flaggedReview({ wrongProduction: false, wrongShow: true }))?.signalCount, 3);
  assert.equal(q(flaggedReview({ publishDate: '2025-06-01' })), null, 'the same cast in an earlier run stays held');
  assert.equal(q(flaggedReview({ publishDate: '2027-03-01' }), { ...show, closingDate: '2026-12-01' }), null, 'so does a later one');
  const late = { ...show, previewsStartDate: '2026-11-06', openingDate: '2026-11-10' };
  assert.equal(q(flaggedReview(), late), null, 'two days before the first performance it is another stop');
  assert.equal(q(flaggedReview({ publishDate: '2026-11-07' }), late)?.signalCount, 3);
  assert.equal(q(flaggedReview({ publishDate: null })), null, 'no date, no proof of the run');
  assert.equal(q(flaggedReview({ fullText: 'Ann Lee, Bob Ray and Cy Doe star.' })), null, 'a scrap is still not a review');
  assert.equal(q(flaggedReview({ wrongProduction: false })), null, 'invalid for another reason stays invalid');
});

// BRO-10370: 71 real reviews stayed hidden because their text names nobody on our cast list.
test('queue: a new review dated inside the run is voted on although it names no cast we hold', () => {
  const noCast = (over = {}) => ({ ...base(), fullText: 'A tense, funny evening.', publishDate: '2026-11-04', firstSeenAt: '2027-01-05T00:00:00Z', ...over });
  const q = (d) => queueCandidate(d, show, 'f.json', opts('wrongShow'));
  assert.deepEqual(q(noCast())?.signals, ['contentTierComplete', 'scorePresent', 'datedInRun']);
  assert.equal(q(noCast({ publishDate: '2025-06-01' })), null, 'another run stays held');
  assert.equal(q(noCast({ assignedScore: null })), null, 'two signals are still too few');
  assert.equal(q(noCast({ firstSeenAt: '2026-11-05T00:00:00Z' })), null, 'the older ones were already read in full');
});

test('queue: needs min signals (default 3) and a recent show', () => {
  assert.equal(queueCandidate({ ...base(), contentTier: 'stub' }, show, 'f.json', opts('wrongShow')), null);
  assert.ok(queueCandidate({ ...base(), contentTier: 'stub' }, show, 'f.json', { ...opts('wrongShow'), minSignals: 2 }));
  assert.equal(queueCandidate(base(), { ...show, openingDate: '2026-01-01' }, 'f.json', opts('wrongShow')), null);
  assert.equal(isRecentShow({ openingDate: '2026-11-20' }, TODAY, 45), true);
  assert.equal(isRecentShow({}, TODAY, 45), false);
});

test('queue: score detection matches the rebuild precedence; rows sort rule-first', () => {
  assert.equal(hasScore({ llmScore: { score: null } }), false);
  assert.equal(hasScore({ llmScore: { score: 60 } }), true);
  const rows = sortQueue([
    { showId: 'b', file: 'x', rule: 'nonReview' }, { showId: 'a', file: 'y', rule: 'cvWrongArticleHighConfidence' },
  ]);
  assert.equal(rows[0].rule, 'cvWrongArticleHighConfidence');
});

test('alert: empty scan returns [], rows route, clean scan resolves, rows never carry text', () => {
  assert.deepEqual(decideHeldOutQueueAlert({ scanned: 0, rows: [] }), []);
  const [d] = decideHeldOutQueueAlert({ scanned: 100, rows: [{ showId: 's', file: 'f.json', rule: 'nonReview', signalCount: 3, fullText: 'SECRET REVIEW TEXT' }] });
  assert.equal(d.action, 'route');
  assert.equal(d.alert.severity, 'warning');
  assert.doesNotMatch(JSON.stringify(d), /SECRET REVIEW TEXT/);
  assert.match(d.alert.description, /s\/f\.json: held out by nonReview/);
  assert.equal(decideHeldOutQueueAlert({ scanned: 100, rows: [] })[0].action, 'resolve');
  assert.equal(d.alert.conditionKey, KEYS.heldOutQueue);
});

// Root cause 1: obituary "aged N" beside a death sat deep in a review that recalls a composer's death.
test('non-review patterns: an age-and-death sentence deep in a review is not an obituary', () => {
  const text = 'Musical is a grim, gritty portrait of late-1980s New York set to a cracking rock soundtrack. Thursday, 15th October, by A Critic. Pictured: two actors in a show. JONATHAN Larson’s hit musical opened off-Broadway 30 years ago. Tragically, Larson died aged 35, the night before its first preview. The show follows a group of friends.';
  assert.equal(heuristicClassify(text), null);
});
test('non-review patterns: a real obituary lead still classifies', () => {
  const r = heuristicClassify('Veteran actor Jo Smith died aged 85 on Tuesday, the theatre confirmed. The funeral will be held next week and a tribute is planned.');
  assert.equal(r.isNonReview, true);
  assert.equal(r.type, 'obituary');
  assert.equal(heuristicClassify('Jo Smith has died. He was a beloved stage actor known for decades of work on Broadway and beyond.').type, 'obituary');
});

// Root cause 2: "to first look at" is a verb phrase in a critic's sentence, not a preview headline.
test('non-review patterns: "to first look at" is not a preview article, "First look at" still is', () => {
  const verb = 'Rope ** By A Critic November 3, 2026: Before getting to this revival, it’s important to first look at what preceded it on the thread culminating in the current play, which was written long ago by a British playwright.';
  assert.equal(heuristicClassify(verb), null);
  const head = 'First look at the new musical opening next month, with a sneak peek at the set. Casting details below for the whole company.';
  assert.equal(heuristicClassify(head).isNonReview, true);
});

// Root cause 3: curly apostrophes made a present title read as missing.
test('content verifier: a curly-apostrophe title in the body counts as present', () => {
  const body = 'Playwright Richard Nelson writes about a family. “We’ll See” is running at the Public Theater until Nov. 29. '.repeat(8);
  const r = heuristicVerify({ scrapedText: body, excerpt: '', showTitle: "We'll See", akaTitles: [] });
  assert.ok(!r.issues.some((i) => /not found in content/.test(i)), JSON.stringify(r.issues));
  const miss = heuristicVerify({ scrapedText: body, excerpt: '', showTitle: 'Totally Other Show', akaTitles: [] });
  assert.ok(miss.issues.some((i) => /not found in content/.test(i)));
});

test('humanRuled: every human clear marker and the flag-stands marker take a file out of the queue', () => {
  for (const f of ['nonReviewManualClear', 'wrongArticleManualClear', 'isNotReviewManualClear', 'heldOutFlagStands', 'wrongShowManualClear']) {
    assert.equal(humanRuled({ [f]: true }), true, f);
  }
  assert.equal(humanRuled({ humanReviewedWrongArticle: false }), true);
  assert.equal(humanRuled({}), false);
});

test('non-review patterns: "first look at" exception tolerates whitespace and still flags a bare preview phrase', () => {
  const { heuristicClassify } = require('../../scripts/lib/non-review-patterns.js');
  const pad = ' A long enough body of text about the production and its cast. '.repeat(8);
  assert.equal(heuristicClassify(`Review.${pad} The critic goes back to  first look at what came before.${pad}`, {})?.type, undefined);
  assert.equal(heuristicClassify(`A first look at the new musical.${pad}`, {})?.type, 'preview_article');
});
