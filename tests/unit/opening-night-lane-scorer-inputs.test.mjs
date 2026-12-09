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

test('aggregatorThumbs folds the DTLI extractor\'s UP/DOWN/MEH to the scorer\'s accepted values and drops unknown ones', () => {
  assert.deepEqual(inl.aggregatorThumbs({ dtliThumb: 'UP', bwwThumb: 'down' }), { dtliThumb: 'Up', bwwThumb: 'Down' });
  assert.deepEqual(inl.aggregatorThumbs({ dtliThumb: 'MEH' }), { dtliThumb: 'Meh' });
  assert.deepEqual(inl.aggregatorThumbs({ dtliThumb: 'thumbs sideways', bwwThumb: 'ROTTEN' }), { bwwThumb: 'Rotten' });
});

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

test('createInlineScoring.scoreReview hands the scorer the aggregator thumbs and printed rating of a fetched review', async () => {
  const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro6626-'));
  const seen = [];
  const sc = inl.createInlineScoring({
    show: { id: 'a-few-good-men-broadway-2026', title: 'A Few Good Men', category: 'play', venue: 'x', type: 'play' }, night: '2026-10-29',
    ledgerDir: dir, now: () => Date.parse('2026-10-29T23:00:00Z'), fetchPage: async () => '', extractArticle: () => '',
    scoreText: async (text, ctx) => { seen.push(ctx); return { score: 60 }; },
  });
  const url = 'https://www.timeout.com/newyork/theater/a-few-good-men-review';
  const rating = { originalScore: '3/5 stars', normalizedScore: 60, source: 'css-stars' };
  const fullText = 'A review body. '.repeat(80);
  await sc.scoreReview({ url, fullText, showId: 'a-few-good-men-broadway-2026', outletId: 'timeout', outlet: 'Time Out' },
    { fullText, rating, aggregator: { bwwThumb: 'Up', dtliThumb: 'Flat' } });
  fs.rmSync(dir, { recursive: true, force: true });
  assert.equal(seen[0].bwwThumb, 'Up');
  assert.equal(seen[0].dtliThumb, 'Flat');
  assert.equal(seen[0].rating.originalScore, '3/5 stars');
});
