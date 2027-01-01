// BRO-10436: the ingest path must refuse a round-up page (theatreinla rows on two tours).
// Pure: the URL's classification, and that the ingest script refuses that classification.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { classifyReviewUrl } = require('../../scripts/lib/non-review-url-patterns.js');

test('the two filed pages classify as round-up pages', () => {
  for (const u of ['https://www.theatreinla.com/oklahoma/9538/', 'https://www.theatreinla.com/stereophonic/10926/']) {
    assert.equal(classifyReviewUrl(u).reason, 'roundup-page', u);
  }
});

test('ingest-review-from-url.js refuses that classification', () => {
  const src = fs.readFileSync(new URL('../../scripts/ingest-review-from-url.js', import.meta.url), 'utf8');
  assert.match(src, /INGEST_REFUSED_URL_REASONS\.has\(verdict\.reason\) \|\| verdict\.reason === 'roundup-page'/);
});
