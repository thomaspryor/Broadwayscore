// BRO-6626: the lane hands the scorer the critic's printed star rating and the aggregators' thumbs. Real functions only:
// ensembleScoreText runs over a stub scoreReviewFile that records the review file it is given (no LLM calls).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const inl = require('../../scripts/lib/opening-night-lane/inline-score.js');
const { detectBandFromReviewFile } = require('../../scripts/lib/star-reliability.js');

function recordingScorer() {
  const seen = [];
  return {
    seen,
    async scoreReviewFile(file) {
      seen.push(file);
      return { success: true, scoredFile: { assignedScore: 60 }, ensembleResult: {} };
    },
  };
}

test('aggregatorThumbs reads only non-empty string verdicts', () => {
  assert.deepEqual(inl.aggregatorThumbs({ bwwThumb: 'Up', dtliThumb: 'Meh', excerpts: { bwwExcerpt: 'x' } }), { bwwThumb: 'Up', dtliThumb: 'Meh' });
  assert.deepEqual(inl.aggregatorThumbs({ bwwThumb: '', dtliThumb: null }), {});
  assert.deepEqual(inl.aggregatorThumbs(undefined), {});
});

test('the review file the scorer receives carries the printed 3/5 rating (band 51-70) and both aggregator thumbs', async () => {
  const scorer = recordingScorer();
  const rating = { originalScore: '3/5 stars', normalizedScore: 60, source: 'css-stars' };
  const ctx = { showId: 's', url: 'https://www.timeout.com/newyork/theater/x-review', outletId: 'timeout', contentTier: 'truncated', rating: inl.ratingFields(rating), ...inl.aggregatorThumbs({ bwwThumb: 'Up', dtliThumb: 'Down' }) };
  await inl.ensembleScoreText(scorer)('A partial copy of the review text.', ctx);
  const file = scorer.seen[0];
  assert.equal(file.bwwThumb, 'Up');
  assert.equal(file.dtliThumb, 'Down');
  const band = detectBandFromReviewFile(file).band;
  assert.deepEqual([band.floor, band.ceiling], [51, 70]);
});

test('no thumbs on the aggregator record means no thumb fields on the file', async () => {
  const scorer = recordingScorer();
  await inl.ensembleScoreText(scorer)('text', { showId: 's', url: 'https://x.test/r', ...inl.aggregatorThumbs({}) });
  assert.ok(!('bwwThumb' in scorer.seen[0]) && !('dtliThumb' in scorer.seen[0]));
});
