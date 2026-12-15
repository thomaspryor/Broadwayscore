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
    it('does not trust a relay whose excerpt belongs to another review (the Book of Mormon cross-attribution)', () => {
      const long = 'A rave about the dazzling choreography and the irresistible leading performance tonight. '.repeat(4);
      const d = rec({ fullText: long, originalScore: '2/5', aggregatorStars: '5/5', llmScore: { score: 91 },
        westEndTheatreExcerpt: 'Brigadoon misty highlands village vanishes centuries bagpipes heather romance' });
      assert.equal(S.decide(d, [v(''), v('')]).result, 'kept');
      // the same relay with an excerpt from this review is trusted
      assert.equal(S.decide({ ...d, westEndTheatreExcerpt: 'the dazzling choreography and the irresistible leading performance' }, [v(''), v('')]).result, 'corrected');
    });
  });

  describe('applyVerdict', () => {
    it('ends the hold: block removed, stamp bound so it is not a row again, no new adjudicated score written', () => {
      const d = S.applyVerdict(rec(), S.decide(rec(), [v('B+', 'Rating: B+'), v('B+', '')]));
      assert.equal(d.autoAcceptBlocked, undefined);
      assert.equal(d.adjudicatedScore, undefined);
      assert.equal(S.ratingVoteSettled(d), true);
      assert.equal(S.isRow(d), false);
    });
    it('a rating that stands pulls an out-of-band adjudicated score into the band, and leaves an in-band one alone', () => {
      assert.equal(S.applyVerdict(rec({ adjudicatedScore: 40 }), { result: 'kept', reason: 'x' }).adjudicatedScore, 77); // B+ is 77-82
      assert.equal(S.applyVerdict(rec({ adjudicatedScore: 80 }), { result: 'confirmed', reason: 'x' }).adjudicatedScore, 80);
    });
    it('a correction moves every primary field with the old rating and re-queues an anchored rescore', () => {
      const d0 = rec({ fullText: 'A rave.', originalScore: '2/5 stars', starRating: '2/5', aggregatorStars: '5/5', llmScore: { score: 91 }, adjudicatedScore: 50 });
      const d = S.applyVerdict(d0, S.decide(d0, [v(''), v('')]));
      assert.equal(d.starRating, '5/5');
      assert.equal(d.originalScore, '5/5');
      assert.equal(d.needsRescore, true);
      assert.equal(d.approvedFixes.length, 2);
      // an old adjudicated score would outrank the anchored re-score in the rebuild: it goes
      assert.equal(d.adjudicatedScore, undefined);
    });
    it('a failed vote (outage, too few models) never settles: it stays a row and only counts', () => {
      let d = rec();
      for (let i = 1; i <= S.MAX_FAILURES + 2; i++) {
        d = S.applyVerdict(d, { result: 'failed', reason: 'x' });
        assert.equal(S.isRow(d), true);
        assert.equal(S.failureCount(d), i);
        assert.equal(d.autoAcceptBlocked, 'LLM score 48 stays outside');
      }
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
    // a settled file whose score is now inside the band (after the re-score a correction queued) is still accepted:
    // the skip applies only when the outcome is not an accept
    assert.match(src, /outcome\.action !== 'accept' && require\('\.\/lib\/rating-vote-settlement'\)\.ratingVoteSettled\(sourceData\)/);
  });
});
