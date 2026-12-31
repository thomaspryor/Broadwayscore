import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { verifyFetchedUrl } = require('../../scripts/lib/scraper.js');
const page = url => `<link rel="canonical" href="${url}">`;
const verify = (requested, canonical) => verifyFetchedUrl(page(canonical), requested).verified;

test('The List accepts only the same news path with its numeric id removed', () => {
  const req = 'https://list.co.uk/news/the-high-life-the-musical-theatre-review-a-delirious-triumph-48248';
  assert.equal(verify(req, 'https://list.co.uk/news/the-high-life-the-musical-theatre-review-a-delirious-triumph'), true);
  assert.equal(verify(req, 'https://list.co.uk/news/a-different-review'), false);
  assert.equal(verify(req, 'https://list.co.uk/other/the-high-life-the-musical-theatre-review-a-delirious-triumph'), false);
  assert.equal(verify(req, 'https://example.com/news/the-high-life-the-musical-theatre-review-a-delirious-triumph'), false);
});

test('The 100 Word Review accepts its Squarespace alias only for the same path', () => {
  const alias = 'https://synthesizer-accordion-e2w3.squarespace.com/king-of-the-yees-at-signature-theatre';
  const canonical = 'https://www.the100wordreview.com/king-of-the-yees-at-signature-theatre';
  assert.equal(verify(alias, canonical), true);
  assert.equal(verify(canonical, alias), true);
  assert.equal(verify(alias, 'https://www.the100wordreview.com/another-review'), false);
  assert.equal(verify(canonical, 'https://synthesizer-accordion-e2w3.squarespace.com/another-review'), false);
});
