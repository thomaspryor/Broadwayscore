import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { findSiblingOverlap } = require('../../scripts/lib/tr-joined-bodies');
const { isTourReviewExcerpt } = require('../../scripts/lib/excerpt-validation');
const shared = 'The invented critic considers the staging and the performances with great care while the actors move across the stage and the audience responds to a carefully constructed scene in the theatre tonight.';

test('rejects a body containing a different critic and outlet review', () => {
  assert.equal(findSiblingOverlap({ outlet: 'Paper A', critic: 'Ada', fullText: shared + ' An unrelated second review follows with a very different critic discussing the cast and direction of this new play.' }, [{ outlet: 'Paper B', critic: 'Bea', fullText: shared }]), true);
});
test('allows the same critic and short common phrases', () => {
  assert.equal(findSiblingOverlap({ outlet: 'Paper B', critic: 'Bea', fullText: shared }, [{ outlet: 'Paper A', critic: 'Ada', fullText: shared + ' Another critic offers a very different view of the production and its actors in a separate article.' }]), false);
  assert.equal(findSiblingOverlap({ outlet: 'Paper A', critic: 'Ada', fullText: shared }, [{ outlet: 'Paper A', critic: 'Ada', fullText: shared }]), false);
  assert.equal(findSiblingOverlap({ outlet: 'Paper A', critic: 'Ada', fullText: 'The actors move across the stage.' }, [{ outlet: 'Paper B', critic: 'Bea', fullText: shared }]), false);
});
test('does not reject an unknown byline or equivalent critic identities', () => {
  const longer = shared + ' An unrelated second passage adds enough words to make the incoming article longer for this test.';
  assert.equal(findSiblingOverlap({ outlet: 'The Times', critic: 'Jane Smith', fullText: longer }, [{ outlet: 'The Times (UK)', outletId: 'times-uk', critic: 'Unknown', fullText: shared }]), false);
  assert.equal(findSiblingOverlap({ outlet: 'Paper A', critic: 'Unnamed', fullText: longer }, [{ outlet: 'Paper B', critic: 'Jane Smith', fullText: shared }]), false);
  assert.equal(findSiblingOverlap({ outlet: 'The Times', critic: 'Renée Smith', fullText: longer }, [{ outlet: 'The Times (UK)', outletId: 'times-uk', critic: 'Renee Smith', fullText: shared }]), false);
  assert.equal(findSiblingOverlap({ outlet: 'Paper A', critic: 'Renée Smith', fullText: longer }, [{ outlet: 'Paper B', critic: 'Renee Smith', fullText: shared }]), false);
});
test('plot description is not a tour, named productions remain tours', () => {
  assert.equal(isTourReviewExcerpt('They appear in a touring production of a farcical sex comedy.').isTourReview, false);
  assert.equal(isTourReviewExcerpt('The touring production of a musical called Cats arrives tonight.').isTourReview, true);
  assert.equal(isTourReviewExcerpt('The touring production of Cats arrives tonight.').isTourReview, true);
  assert.equal(isTourReviewExcerpt('The touring production of the play arrives tonight.').isTourReview, true);
});

test('does not reject a clean long review sharing only a short fragment with a shorter joined sibling', () => {
  const fragment = Array.from({ length: 60 }, (_, i) => `fragment${i}`).join(' ');
  const clean = fragment + ' ' + Array.from({ length: 370 }, (_, i) => `clean${i}`).join(' ');
  const joined = fragment + ' ' + Array.from({ length: 200 }, (_, i) => `other${i}`).join(' ');
  assert.equal(findSiblingOverlap({ outlet: 'Paper A', critic: 'Ada', fullText: clean }, [{ outlet: 'Paper B', critic: 'Bea', fullText: joined }]), false);
});
