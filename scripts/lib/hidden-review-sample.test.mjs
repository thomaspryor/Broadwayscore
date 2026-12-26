// LIVE-DATA-LANE: BRO-9533 audit sample is a committed snapshot read by the shape tests; guard tests below use inline fixtures only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// BRO-9533: shape of the hidden-review audit sample.
const f = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../data/audit/hidden-review-sample-2026-12.json');
const s = JSON.parse(fs.readFileSync(f, 'utf8'));

test('two groups of 30 rows', () => {
  assert.deepEqual(Object.keys(s.groups).sort(), ['noTextOrScoreSignal', 'unverifiableWebSearchRow']);
  for (const rows of Object.values(s.groups)) assert.equal(rows.length, 30);
});

test('every row has a known verdict, confidence, evidence text and evidence url (or none for NOT_A_REVIEW_FILE/no-url rows)', () => {
  for (const [g, rows] of Object.entries(s.groups)) {
    const seen = new Set();
    for (const r of rows) {
      const id = `${g}:${r.showId}/${r.file}`;
      assert.ok(s.verdicts.includes(r.verdict), `${id} verdict ${r.verdict}`);
      assert.ok(['high', 'med', 'low'].includes(r.confidence), `${id} confidence`);
      assert.ok(r.evidence && r.evidence.length > 10, `${id} evidence`);
      assert.ok(r.showId && r.file, `${id} ids`);
      if (r.url) assert.match(r.evidenceUrl, /^https?:\/\//, `${id} evidenceUrl`);
      assert.ok(!seen.has(id), `${id} duplicate`);
      seen.add(id);
    }
  }
});

test('_-prefixed files are tagged NOT_A_REVIEW_FILE', () => {
  for (const rows of Object.values(s.groups))
    for (const r of rows) assert.equal(r.file.startsWith('_'), r.verdict === 'NOT_A_REVIEW_FILE', r.file);
});

// ---- BRO-9534: guards for the three misclassification patterns the sample found ----
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

test('P1: Vulture theater-<headline> slug is not a review-slug downgrade; a box-office slug still is', () => {
  const { evaluateSerpAcceptance } = require('./serp-review-acceptance.js');
  const prev = 'https://www.vulture.com/2017/12/theater-review-once-on-this-island-revival.html';
  const real = evaluateSerpAcceptance({ url: 'https://www.vulture.com/2017/12/theater-the-performances-that-carry-once-on-this-island.html', title: 'The Performances That Carry Once on This Island', showTitle: 'Once on This Island', previousUrl: prev });
  assert.deepEqual(real, { ok: true, reason: null });
  const otherShow = evaluateSerpAcceptance({ url: 'https://www.vulture.com/2017/12/theater-the-best-things-on-stage-this-week.html', title: 'Best things', showTitle: 'Once on This Island', previousUrl: prev });
  assert.equal(otherShow.reason, 'review-slug-downgrade');
  const bad = evaluateSerpAcceptance({ url: 'https://www.thr.com/business/business-news/broadway-box-office-outsiders-123/', title: 'Broadway Box Office', showTitle: 'The Outsiders', previousUrl: 'https://www.thr.com/theater/reviews/the-outsiders-broadway-review-123/' });
  assert.equal(bad.reason, 'review-slug-downgrade');
});

test('P2: excerpt/byline nits in CV text are not a strong different-show signal; real ones still are', () => {
  const { hasStrongDifferentShowSignal } = require('./review-guards.js');
  assert.equal(hasStrongDifferentShowSignal(
    ["Critical excerpt 'Cherry Jones brings her considerable star power' does not appear in scraped text", "Critic name not found in scraped content"],
    "While this is clearly a review of Mrs. Warren's Profession, the known excerpt provided in expected data is entirely absent."), false);
  assert.equal(hasStrongDifferentShowSignal([], 'The scraped content is a completely different show.'), true);
  assert.equal(hasStrongDifferentShowSignal([], 'The critic reviews a completely different show.'), true);
  assert.equal(hasStrongDifferentShowSignal([], 'Critic name not found; this is a completely different show.'), true);
  assert.equal(hasStrongDifferentShowSignal(['Expected show Hamlet does not appear in the text'], ''), true);
});

test('P3a: body naming the show cast is not quarantined for a missing title; no cast evidence still nulls', () => {
  const { evaluateShowMentionGuard } = require('./review-guards.js');
  const show = { openingDate: '2026-06-01', previewsStartDate: '2026-05-20', cast: ['Helen George', 'Rufus Hound', 'Jane Doe Smith'].map((name) => ({ name })) };
  const body = 'Helen George shines and Rufus Hound steals scenes. '.repeat(60);
  const noTitle = { valid: false, confidence: 'high', reason: 'title missing' };
  assert.equal(evaluateShowMentionGuard({ publishDate: '2026-06-04' }, body, 400, noTitle, show).action, 'skip');
  // same cast, review published years outside the run window (revival / earlier production): still quarantined
  assert.equal(evaluateShowMentionGuard({ publishDate: '2019-06-04' }, body, 400, noTitle, show).action, 'null-text');
  assert.equal(evaluateShowMentionGuard({ publishDate: '2026-06-04' }, body, 400, noTitle, { ...show, cast: [] }).action, 'null-text');
  assert.equal(evaluateShowMentionGuard({}, body, 400, noTitle).action, 'null-text');
});

test('P3b: a pun slug on a review path is retried, not stamped url_names_other_show; unrelated news still is', () => {
  const { storedUrlWorthRetry } = require('./gap-strategy-table.js');
  const show = { title: 'Wolves', venue: 'Redtwist Theatre', category: 'regional', previewsStartDate: '2023-09-01' };
  assert.equal(storedUrlWorthRetry({ url: 'https://chicagoreader.com/arts-culture/theater-review/lycan-it-rough/', show }).ok, true);
  assert.equal(storedUrlWorthRetry({ url: 'https://variety.com/2026/legit/news/broadway-review-roundup-for-other-show-plus-more-words-1236/', show }).ok, false);
  assert.equal(storedUrlWorthRetry({ url: 'https://variety.com/2026/digital/news/ben-affleck-ai-startup-funding-1236000000/', show }).reason, 'url_names_other_show');
});

test('census: _-prefixed sidecars are sidecar-not-review, never noTextOrScoreSignal', () => {
  const { explainExclusion } = require('./review-guards.js');
  assert.equal(explainExclusion({ showId: 'x' }, {}, '/d/review-texts/x/_blocklist.json'), 'sidecar-not-review');
  assert.notEqual(explainExclusion({ showId: 'x' }, {}, '/d/review-texts/x/nyt--a.json'), 'sidecar-not-review');
});
