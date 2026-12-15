// Unit tests for the rating-dispute vote (BRO-9400): reviews the adjudication queue blocked on a rating dispute are
// settled by models, never left for a person. Tests the real module via require().

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const S = require('../../scripts/lib/rating-vote-settlement');

const TEXT = 'A long review of the show. Rating: B+ (Tickets: telecharge.com). More words follow here.';
const rec = (over = {}) => ({ url: 'https://ew.com/x', fullText: TEXT, autoAcceptBlocked: 'LLM score 48 stays outside', originalScore: 'B+', llmScore: { score: 48 }, ...over });
const v = (rating, quote = '') => ({ model: 'm', verdict: { rating, quote } });

describe('rating-vote-settlement', () => {
  it('reads the recorded rating from the first primary field with a band', () => {
    assert.deepEqual(S.recordedRating({ starRating: '3/5', originalScore: 'B+' }), { field: 'starRating', value: '3/5', raw: '3/5', floor: 51, ceiling: 70 });
    assert.equal(S.recordedRating({ aggregatorStars: '4/5' }), null); // a relay never binds
  });

  it('parses replies and refuses junk', () => {
    assert.deepEqual(S.parseReply('ok {"rating":"4/5","quote":"four stars","why":"x"}'), { rating: '4/5', quote: 'four stars' });
    assert.equal(S.parseReply('no json'), null);
    assert.equal(S.parseReply('{"quote":"x"}'), null);
  });

  describe('decide', () => {
    it('confirms the recorded rating when every model quotes the same one from the text', () => {
      assert.equal(S.decide(rec(), [v('B+', 'Rating: B+'), v('B+', '')]).result, 'confirmed');
    });
    it('corrects to a different printed rating only when quoted and unanimous', () => {
      const d = rec({ fullText: 'Great show. Grade: A (Tickets: x).' });
      const out = S.decide(d, [v('A', 'Grade: A'), v('A', 'Grade: A')]);
      assert.equal(out.result, 'corrected');
      assert.equal(S.decide(d, [v('A', 'not in the text'), v('A', '')]).result, 'kept');
      assert.equal(S.decide(d, [v('A', 'Grade: A'), v('B', 'x')]).result, 'kept');
    });
    it('keeps the recorded rating when the text prints none or models split', () => {
      assert.equal(S.decide(rec(), [v(''), v('')]).result, 'kept');
      assert.equal(S.decide(rec(), [v('B+', 'Rating: B+'), v('')]).result, 'kept');
    });
    it('fails with fewer than 2 answers', () => {
      assert.equal(S.decide(rec(), [v('B+', 'Rating: B+'), { model: 'x', verdict: null }]).result, 'failed');
    });
    it('corrects to the aggregator relay when the text prints none and the score agrees with the relay', () => {
      const d = rec({ fullText: 'A rave.', originalScore: '2/5 stars', starRating: '2/5', aggregatorStars: '5/5', llmScore: { score: 91 } });
      const out = S.decide(d, [v(''), v('')]);
      assert.equal(out.result, 'corrected');
      assert.equal(out.printed, '5/5');
      // ... but not when the score sits in neither band
      assert.equal(S.decide({ ...d, llmScore: { score: 75 } }, [v(''), v('')]).result, 'kept');
    });
  });

  describe('applyVerdict', () => {
    it('ends the hold: score in the band, block removed, stamp bound so it is not a row again', () => {
      const d = S.applyVerdict(rec(), S.decide(rec(), [v('B+', 'Rating: B+'), v('B+', '')]));
      assert.equal(d.autoAcceptBlocked, undefined);
      assert.equal(d.adjudicatedScore, 77); // 48 clamped into B+ (77-82)
      assert.equal(S.ratingVoteSettled(d), true);
      assert.equal(S.isRow(d), false);
    });
    it('a correction moves every primary field with the old rating and re-queues an anchored rescore', () => {
      const d0 = rec({ fullText: 'A rave.', originalScore: '2/5 stars', starRating: '2/5', aggregatorStars: '5/5', llmScore: { score: 91 } });
      const d = S.applyVerdict(d0, S.decide(d0, [v(''), v('')]));
      assert.equal(d.starRating, '5/5');
      assert.equal(d.originalScore, '5/5');
      assert.equal(d.needsRescore, true);
      assert.equal(d.approvedFixes.length, 2);
      assert.equal(d.adjudicatedScore, 91);
    });
    it('counts failures, then settles as kept after MAX_FAILURES', () => {
      let d = rec();
      for (let i = 1; i < S.MAX_FAILURES; i++) {
        d = S.applyVerdict(d, { result: 'failed', reason: 'x' });
        assert.equal(S.isRow(d), true);
        assert.equal(S.failureCount(d), i);
      }
      d = S.applyVerdict(d, { result: 'failed', reason: 'x' });
      assert.equal(d.ratingVoteSettlement.result, 'kept');
      assert.equal(S.isRow(d), false);
    });
    it('a new text or a changed rating re-opens the question', () => {
      const d = S.applyVerdict(rec(), { result: 'kept', reason: 'x' });
      d.autoAcceptBlocked = 'again';
      assert.equal(S.isRow({ ...d, fullText: TEXT + ' Updated.' }), true);
      assert.equal(S.isRow({ ...d, originalScore: 'C' }), true);
    });
  });
});

describe('adjudicate-review-queue hands blocks to the vote', () => {
  it('no longer tells anyone to check the rating by hand, and skips settled files', async () => {
    const fs = await import('node:fs');
    const src = fs.readFileSync(new URL('../../scripts/adjudicate-review-queue.js', import.meta.url), 'utf8');
    assert.doesNotMatch(src, /leaving it for a human|check the extracted rating/);
    assert.match(src, /ratingVoteSettled\(sourceData\)/);
  });
});
