// BRO-9516: which invalid review files the archive recovery may try to repair.
// Fixtures are synthetic.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { isJunkBodyInvalidRecord } = require('./wayback-invalid-garbage.js');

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
