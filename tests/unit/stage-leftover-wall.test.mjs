// RULE21 BRO-10005: a score must not protect a stored account wall from recollection.
// Synthetic fixtures only. Exercise the production selection predicate and detector.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { isGarbageContent } = require('../../scripts/lib/content-quality');
const { isSoft404Body } = require('../../scripts/lib/soft-404-body');
const { shouldSkipScoredReview, shouldRetryFetch } = require('../../scripts/lib/review-guards');
const { mayShortCircuitCollected } = require('../../scripts/lib/url-corrected-refetch');

function selectionOptions(data) {
  return {
    isTruncated: false,
    hasGarbageText: isGarbageContent(data.fullText).isGarbage || isSoft404Body(data.fullText),
    datelessDateRetry: false,
    completeSkip: data.contentTier === 'complete',
    scoredSkip: shouldSkipScoredReview(data, 0),
  };
}

const wall = {
  outletId: 'thestage',
  contentTier: 'invalid',
  assignedScore: 71,
  fullText: 'Create a free account to continue reading this article. Register or login below to unlock three free articles every month.',
};

for (const contentTier of ['invalid', 'complete']) {
  test(`scored Stage account wall is not treated as collected (${contentTier})`, () => {
    const data = { ...wall, contentTier };
    const options = selectionOptions(data);
    assert.equal(options.hasGarbageText, true);
    assert.equal(options.scoredSkip, true);
    assert.equal(mayShortCircuitCollected(data, options), false);
  });
}

for (const [name, fullText] of [
  ['consent wall', 'Manage your cookie preferences. Your consent will be valid for twelve months. Choose whether to allow data processing by our partners.'],
  ['error page', 'Page not found. The requested page could not be found on this website. Please return to the homepage to browse our latest articles.'],
]) {
  test(`scored ${name} at another outlet is not treated as collected`, () => {
    const data = { ...wall, outletId: 'example', fullText };
    const options = selectionOptions(data);
    assert.equal(options.hasGarbageText, true);
    assert.equal(options.scoredSkip, true);
    assert.equal(mayShortCircuitCollected(data, options), false);
  });
}

test('unscored wall stays eligible for the existing fetch gate', () => {
  const data = { ...wall, assignedScore: null };
  assert.equal(mayShortCircuitCollected(data, selectionOptions(data)), false);
});

test('recovered scored review text stays protected', () => {
  const data = {
    ...wall,
    contentTier: 'complete',
    fullText: 'The cast brings remarkable warmth to this production. The spare staging gives each performer room to develop a distinct character. A measured final scene rewards the audience with a moving resolution.',
  };
  const options = selectionOptions(data);
  assert.equal(options.hasGarbageText, false);
  assert.equal(mayShortCircuitCollected(data, options), true);
  assert.equal(mayShortCircuitCollected(data, { ...options, completeSkip: false }), true);
});

test('recollection does not bypass abandonment or spend limits', () => {
  const data = { ...wall, fetchDiscoveryAbandoned: true };
  assert.equal(mayShortCircuitCollected(data, selectionOptions(data)), false);
  const gate = shouldRetryFetch(
    { status: 'closed', closingDate: '2024-01-01', category: 'broadway' },
    data,
    { failureReason: 'garbage_content', failureCount: 3 },
  );
  assert.equal(gate.shouldRetry, false);
  assert.equal(gate.reason, 'abandoned');
});

test('explicit protection of a corrected record with stored text still wins', () => {
  for (const protection of [{ _locked: true }, { manualContentTier: 'complete' }]) {
    const data = { ...wall, ...protection, needsRefetch: true, urlCorrectedFrom: 'https://example.test/old' };
    assert.equal(mayShortCircuitCollected(data, selectionOptions(data)), true);
  }
});
