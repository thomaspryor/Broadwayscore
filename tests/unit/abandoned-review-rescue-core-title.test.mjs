import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { showEvidence, candidate } = require('../../scripts/lib/abandoned-review-rescue');
const show = { title: 'One Day – The Musical' };
const data = { url: 'https://example.com/review', outlet: 'Example', criticName: 'A Critic', publishDate: '2026-12-01' };
const row = { recent: true, bucket: 'url_content_mismatch', outletId: 'example' };

test('short core title in a review headline or page title is evidence for rescue', () => {
  assert.equal(showEvidence({ ...data, headline: 'One Day at the Garrick Theatre' }, show), 'text:headline');
  for (const htmlTitle of ['ONE DAY review by the outlet at Garrick Theatre', 'One Day at The Garrick Theatre - Musical Theatre Musings']) {
    assert.equal(showEvidence(data, show, { htmlTitle }), 'page-title');
    assert.equal(candidate({ row, data, show, tier: 3, fetchFailure: { htmlTitle } }), null);
  }
});

test('generic core words elsewhere and non-review indexes are not evidence', () => {
  for (const htmlTitle of ['Just For One Day – The Live Aid Musical', 'A story about one day at the theatre', 'Reviews of One Day']) {
    assert.equal(showEvidence(data, show, { htmlTitle }), null);
  }
  assert.equal(showEvidence({ ...data, fullText: 'One day it happened. One day it happened again.' }, show), null);
});
