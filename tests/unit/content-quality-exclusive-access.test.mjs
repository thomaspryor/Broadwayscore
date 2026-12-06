import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { detectPaywall, isGarbageContent } = require('../../scripts/lib/content-quality.js');

test('exclusive access and content in review prose are not paywalls', () => {
  for (const text of [
    'The lanyard grants him exclusive access to Cloudland.',
    'The production gives the audience exclusive access to the characters.',
    'The play explores who controls exclusive content in this fictional world.',
  ]) {
    assert.equal(detectPaywall(text).detected, false, text);
    const review = `${text} ${'The production and cast give a compelling performance on stage. '.repeat(20)}`;
    assert.equal(isGarbageContent(review).isGarbage, false, text);
  }
});

test('standalone exclusive access and content prompts remain paywall signals', () => {
  for (const text of ['Exclusive access', 'Exclusive content', 'Review introduction\nExclusive access\nJoin now']) {
    assert.equal(detectPaywall(text).detected, true, text);
  }
  assert.equal(detectPaywall('Subscribe to continue reading for exclusive access.').detected, true);
});
