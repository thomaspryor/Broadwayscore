// LIVE-DATA-LANE: the writer reads data/shows.json and data/critic-registry.json (untracked core data). Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
/**
 * BRO-8830: the coverage probe's "Coverage: adversarial probe" health row kept
 * coming back (BRO-7838, BRO-7975, BRO-8753). Its 2026-12-08 return was a gap
 * that auto-ingest sent but could never land: LouReviews' 2026-10-26 "show
 * focus" interview of Pulman & Stilgoe sat in loureviews--louise-penn.json,
 * rejected as not_a_review, and the same critic's 2026-11-07 review merged
 * into it as "no-changes" (the rejection held it out). The review was never
 * written, so every recheck still saw the gap.
 *
 * A slot held only by a not_a_review rejection is now superseded by the same
 * critic's LATER review at a different url, through the BRO-4956 path.
 * Exercises the real predicate and the real writer.
 *
 * Run: node --test tests/unit/bro-8830-non-review-slot-superseded.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { flaggedSlotSupersededBy, isNonReviewPieceSlot } = require('../../scripts/lib/review-slot-guards.js');
const { createOrMergeReviewFile } = require('../../scripts/lib/review-file-writer.js');

const SHOW = {
  id: 'pulman-and-stilgoe-hooray-for-hollywood-off-west-end-2026',
  title: 'Pulman & Stilgoe: Hooray For Hollywood', venue: "Wilton's Music Hall",
  category: 'off-west-end', openingDate: '2026-11-03', previewsStartDate: '2026-11-03',
};
const PREVIEW = {
  outletId: 'loureviews', outlet: 'LouReviews', criticName: 'Louise Penn',
  url: 'https://loureviews.blog/2026/10/26/show-focus-liza-pulman-and-joe-stilgoe-on-hooray-for-hollywood/',
  publishDate: '2026-10-26', contentTier: 'complete', rejectionReason: 'not_a_review',
  fullText: 'An interview with Liza Pulman and Joe Stilgoe about their new show. '.repeat(20),
};
const REVIEW_URL = 'https://loureviews.blog/2026/11/07/concert-review-liza-pulman-and-joe-stilgoe-in-hooray-for-hollywood-at-wiltons-music-hall/';
const SLOT = 'loureviews--louise-penn.json';

function seed(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bro-8830-'));
  const showDir = path.join(root, SHOW.id);
  fs.mkdirSync(showDir, { recursive: true });
  for (const [f, d] of Object.entries(files)) fs.writeFileSync(path.join(showDir, f), JSON.stringify(d));
  return { root, showDir };
}

function ingestReview(root, extra = {}) {
  return createOrMergeReviewFile(SHOW.id, {
    outletId: 'loureviews', outlet: 'LouReviews', criticName: 'Louise Penn',
    url: REVIEW_URL, source: 'ingest-urls',
    fields: { publishDate: '2026-11-07', fullText: "Pulman and Stilgoe at Wilton's Music Hall were a delight. ".repeat(30), ...extra },
  }, { reviewTextsDir: root, show: SHOW });
}

test('a not_a_review slot is a non-review piece; other flags or none are not', () => {
  assert.equal(isNonReviewPieceSlot(PREVIEW), true);
  assert.equal(isNonReviewPieceSlot({ ...PREVIEW, rejectionReason: 'garbage_text' }), false, 'a bad extraction of the same article self-heals in place');
  assert.equal(isNonReviewPieceSlot({ ...PREVIEW, rejectionReason: undefined }), false);
  assert.equal(isNonReviewPieceSlot(null), false);
});

test('the same critic\'s later review at another url supersedes the rejected preview', () => {
  assert.equal(flaggedSlotSupersededBy(PREVIEW, { url: REVIEW_URL, publishDate: '2026-11-07', criticNamed: true }, SHOW), true);
});

test('never superseded: same url, earlier or same date, locked, duplicate or a garbage_text rejection', () => {
  const inc = { url: REVIEW_URL, publishDate: '2026-11-07', criticNamed: true };
  assert.equal(flaggedSlotSupersededBy({ ...PREVIEW, url: REVIEW_URL }, inc, SHOW), false, 'same url is the same record');
  assert.equal(flaggedSlotSupersededBy(PREVIEW, { ...inc, publishDate: '2026-10-20' }, SHOW), false, 'an earlier piece never replaces a later one (no swap-back on re-ingest)');
  assert.equal(flaggedSlotSupersededBy(PREVIEW, { ...inc, publishDate: '2026-10-26' }, SHOW), false, 'same date reads as the same article');
  for (const patch of [{ _locked: true }, { urlManualOverride: true }, { duplicateOf: 'x.json' }, { rejectionReason: 'garbage_text' }]) {
    assert.equal(flaggedSlotSupersededBy({ ...PREVIEW, ...patch }, inc, SHOW), false, JSON.stringify(patch));
  }
});

test('writer: the review is written clean and the preview goes to the graveyard', () => {
  const { root, showDir } = seed({ [SLOT]: PREVIEW });
  try {
    const res = ingestReview(root);
    assert.notEqual(res.action, 'skipped', JSON.stringify(res));
    const landed = JSON.parse(fs.readFileSync(path.join(showDir, SLOT), 'utf8'));
    assert.equal(landed.url, REVIEW_URL);
    assert.equal(landed.rejectionReason, undefined, 'the review must not inherit the preview\'s rejection');
    const retired = JSON.parse(fs.readFileSync(path.join(root, '_superseded-misattributed', `${SHOW.id}--${SLOT}`), 'utf8'));
    assert.equal(retired.url, PREVIEW.url);
    assert.equal(retired.supersededBy, REVIEW_URL);
    assert.match(retired.supersededReason, /non-review-slot-superseded/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('writer: a garbage_text slot at a different url is left alone (no supersede)', () => {
  const { root, showDir } = seed({ [SLOT]: { ...PREVIEW, rejectionReason: 'garbage_text' } });
  try {
    ingestReview(root);
    assert.equal(fs.existsSync(path.join(root, '_superseded-misattributed')), false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(showDir, SLOT), 'utf8')).rejectionReason, 'garbage_text');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// Ship-check findings (Claude, Codex, Gemini reviewers).
test('both dates are required and parsed (legacy "October 26, 2026" format works)', () => {
  const inc = { url: REVIEW_URL, publishDate: '2026-11-07', criticNamed: true };
  assert.equal(flaggedSlotSupersededBy({ ...PREVIEW, publishDate: undefined }, inc, SHOW), false, 'dateless slot: no chronology, no supersede');
  assert.equal(flaggedSlotSupersededBy(PREVIEW, { ...inc, publishDate: undefined }, SHOW), false, 'dateless incoming: no supersede');
  assert.equal(flaggedSlotSupersededBy({ ...PREVIEW, publishDate: 'October 26, 2026' }, inc, SHOW), true, 'legacy date earlier than the review');
  assert.equal(flaggedSlotSupersededBy({ ...PREVIEW, publishDate: 'November 20, 2026' }, inc, SHOW), false, 'legacy date later than the incoming');
});

test('a human-held non-review slot never moves', () => {
  const inc = { url: REVIEW_URL, publishDate: '2026-11-07', criticNamed: true };
  for (const patch of [{ nonReviewManualClear: true }, { urlVerified: true }, { humanReviewScore: 70 }, { manualContentTier: 'complete' },
    { source: 'manual-entry' }, { protectedFields: ['url'] }, { wrongArticleManualClear: true }]) {
    assert.equal(flaggedSlotSupersededBy({ ...PREVIEW, ...patch }, inc, SHOW), false, JSON.stringify(patch));
  }
});

test('the replacement url must say review: a later feature or interview never retires the slot', () => {
  const feature = 'https://loureviews.blog/2026/11/20/meet-the-band-behind-pulman-and-stilgoe-hooray-for-hollywood/';
  assert.equal(flaggedSlotSupersededBy(PREVIEW, { url: feature, publishDate: '2026-11-20', criticNamed: true }, SHOW), false);
});

test('writer: re-ingesting the old preview url after the supersede leaves the review in place', () => {
  const { root, showDir } = seed({ [SLOT]: PREVIEW });
  try {
    ingestReview(root);
    createOrMergeReviewFile(SHOW.id, {
      outletId: 'loureviews', outlet: 'LouReviews', criticName: 'Louise Penn', url: PREVIEW.url, source: 'ingest-urls',
      fields: { publishDate: '2026-10-26', fullText: PREVIEW.fullText },
    }, { reviewTextsDir: root, show: SHOW });
    const live = JSON.parse(fs.readFileSync(path.join(showDir, SLOT), 'utf8'));
    assert.equal(live.url, REVIEW_URL, 'the preview must not take the slot back');
    assert.match(live.fullText, /were a delight/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an unresolved incoming byline never retires a non-review slot (BRO-3182)', () => {
  assert.equal(flaggedSlotSupersededBy(PREVIEW, { url: REVIEW_URL, publishDate: '2026-11-07', criticNamed: false }, SHOW), false);
  assert.equal(flaggedSlotSupersededBy(PREVIEW, { url: REVIEW_URL, publishDate: '2026-11-07' }, SHOW), false, 'criticNamed missing = not named');
});
