// BRO-9516: which invalid review files the archive recovery may try to repair.
// Fixtures are synthetic.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { isJunkBodyInvalidRecord, clearJunkBodyNonReview } = require('./wayback-invalid-garbage.js');

const DEAD = 'Page not found. Sorry, the page you are looking for does not exist.';
const REAL = 'The production at the theatre is brisk and the cast give the play real warmth on stage. '.repeat(20);

test('an invalid file with a dead-page body qualifies', () => {
  assert.equal(isJunkBodyInvalidRecord({ contentTier: 'invalid', fullText: DEAD }), true);
});

test('wrong show, wrong production and wrong article never qualify', () => {
  for (const flag of ['wrongShow', 'wrongProduction', 'wrongArticle']) {
    assert.equal(isJunkBodyInvalidRecord({ contentTier: 'invalid', fullText: DEAD, [flag]: true }), false, flag);
  }
});

test('an invalid file whose body is a real review does not qualify', () => {
  assert.equal(isJunkBodyInvalidRecord({ contentTier: 'invalid', fullText: REAL }), false);
});

test('other tiers and empty bodies do not qualify', () => {
  assert.equal(isJunkBodyInvalidRecord({ contentTier: 'excerpt', fullText: DEAD }), false);
  assert.equal(isJunkBodyInvalidRecord({ contentTier: 'invalid', fullText: '' }), false);
  assert.equal(isJunkBodyInvalidRecord(null), false);
});

test("a person's call or a cleared-garbage mark never qualifies", () => {
  for (const extra of [{ manualContentTier: 'invalid' }, { _locked: true }, { textStatus: 'garbage_cleared' }]) {
    assert.equal(isJunkBodyInvalidRecord({ contentTier: 'invalid', fullText: DEAD, ...extra }), false, JSON.stringify(extra));
  }
});

test('a wrong-show or human rejection keeps it out; an automated text-quality one does not', () => {
  const base = { contentTier: 'invalid', fullText: DEAD };
  assert.equal(isJunkBodyInvalidRecord({ ...base, rejectionReason: 'wrong_show', rejectedBy: ['ensemble-scoreability-check'] }), false);
  assert.equal(isJunkBodyInvalidRecord({ ...base, rejectionReason: 'garbage_text', rejectedBy: 'manual' }), false);
  assert.equal(isJunkBodyInvalidRecord({ ...base, rejectionReason: 'garbage_text', rejectedBy: 'ensemble-scoreability-check' }), true);
});

test('a model "not a review" call on the junk body is cleared with a breadcrumb', () => {
  const d = { isNonReview: true, nonReviewType: 'news', nonReviewClassifiedBy: 'gemini', isNonReviewReason: 'stored body is a domain-for-sale page' };
  assert.equal(clearJunkBodyNonReview(d), true);
  assert.equal(d.isNonReview, false);
  assert.equal(d.isNonReviewReason, null);
  assert.equal(d.nonReviewBeforeJunkRepair.nonReviewClassifiedBy, 'gemini');
});

test("a person's not-a-review call stands", () => {
  for (const extra of [{ manualNonReviewSet: true }, { manualNonReviewBy: 'tom' }, { manualReviewedBy: 'tom' }]) {
    const d = { isNonReview: true, ...extra };
    assert.equal(clearJunkBodyNonReview(d), false);
    assert.equal(d.isNonReview, true);
  }
});
