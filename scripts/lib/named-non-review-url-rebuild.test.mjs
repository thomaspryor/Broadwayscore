// The named-non-review-URL rule must be enforced by the REBUILD, not only by
// explainExclusion(). Until 2026-09-25 it lived only in explainExclusion, so
// nytg /show/ listings and Stage /news/ items from SERP discovery stayed on
// the site (la-traviata-off-broadway-2026, the-infinite-wrench, kiss-of-the-
// spider-woman-1993, mamma-mia-2001).
import './shows-json-empty-fixture.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { isNamedNonReviewUrlRecord, explainExclusion } = require('./review-guards.js');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const junk = {
  showId: 'mamma-mia-2001', outletId: 'thestage', criticName: 'Unknown', source: 'serp-discovery',
  url: 'https://www.thestage.co.uk/news/mamma-mia-to-return-to-broadway-after-10-years-away',
  assignedScore: 60, contentTier: 'stub',
};

test('predicate: unvetted SERP record on a curated non-review URL shape', () => {
  assert.equal(isNamedNonReviewUrlRecord(junk), true);
  assert.equal(isNamedNonReviewUrlRecord({ ...junk, url: 'https://www.newyorktheatreguide.com/show/25619-la-traviata' }), true);
  assert.equal(isNamedNonReviewUrlRecord({ ...junk, source: 'show-score-playwright' }), false, 'vetted source untouched');
  assert.equal(isNamedNonReviewUrlRecord({ ...junk, namedNonReviewUrlManualClear: true }), false, 'escape hatch');
  assert.equal(isNamedNonReviewUrlRecord({ ...junk, url: 'https://www.thestage.co.uk/reviews/mamma-mia-review' }), false, 'real review path');
  assert.equal(isNamedNonReviewUrlRecord(null), false);
});

test('BRO-10200: a film-fan or book-shop site is never a stage review, whichever source found it', () => {
  const fan = {
    showId: 'skylight-west-end-2014', outletId: 'letterboxd', criticName: 'Pat Example', source: 'serp-discovery',
    url: 'https://letterboxd.com/someone/film/national-theatre-live-skylight/',
    fullText: 'A long enough body of review text. '.repeat(40), publishDate: '2014-07-19',
  };
  for (const source of ['serp-discovery', 'opening-night-discovery', 'show-score', undefined]) {
    // wrongProductionOverride is what the recheck stamps when it clears a row.
    const row = { ...fan, source, wrongProductionOverride: true, wrongArticleManualClear: true };
    assert.equal(explainExclusion(row, { id: fan.showId }), 'namedNonReviewUrl', String(source));
  }
  assert.equal(isNamedNonReviewUrlRecord({ ...fan, url: 'https://timesbookshop.co.uk/a-play-9781839044472/' }), true);
  assert.equal(isNamedNonReviewUrlRecord({ ...fan, allowNonReviewUrl: true }), false);
  assert.equal(isNamedNonReviewUrlRecord({ ...fan, namedNonReviewUrlManualClear: true }), false);
  // Only the host decides for rows on file: these slugs read like announcements but the first is a real review.
  for (const url of [
    'http://www.theatrereviews.com/allegiance-at-the-longacre-theatre-tickets-on-sale-through-sunday-september-25-2016/',
    'https://www.example-outlet.com/2015/09/21/first-listen-cast-recording-a-show',
  ]) assert.equal(isNamedNonReviewUrlRecord({ ...fan, source: 'show-score', url }), false, url);
});

test('explainExclusion and the predicate agree', () => {
  // main's listing-page URL rule (blockedReviewUrl, audit S1-T0) now runs
  // earlier and also catches this /news/ shape; either reason means excluded.
  const EXCLUDED = ['namedNonReviewUrl', 'blockedReviewUrl'];
  assert.ok(EXCLUDED.includes(explainExclusion(junk, { id: 'mamma-mia-2001' })));
  const nytgShow = { ...junk, url: 'https://www.newyorktheatreguide.com/show/25619-la-traviata' };
  assert.ok(EXCLUDED.includes(explainExclusion(nytgShow, { id: 'la-traviata-2026' })));
});

test('rebuild-all-reviews.js enforces the predicate in its main loop', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'rebuild-all-reviews.js'), 'utf8');
  assert.match(src, /if \(isNamedNonReviewUrlRecord\(data\)\) \{\s*logExclusion\("skippedNamedNonReviewUrl"/);
  assert.ok(
    src.indexOf('isNamedNonReviewUrlRecord(data)') < src.indexOf('logExclusion("skippedNonReview"'),
    'must run before the later branches that write flags back to disk',
  );
});
