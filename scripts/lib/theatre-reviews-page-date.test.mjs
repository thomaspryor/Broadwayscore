import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
// checkArchiveCategory reads shows.json for its sibling guards: point it at a fixture (live-data-lane).
const { useShowsFixture } = require('./shows-json-fixture.js');
process.on('exit', useShowsFixture([{ id: 'h', title: 'How The Other Half Loves', category: 'west-end' }]));
const { checkArchiveCategory } = require('./archive-cache-guard.js');
const { checkTheatreReviewsPage } = require('./theatre-reviews-page-date.js');

// Synthetic pages: title, canonical host, the two WordPress date metas, one body line.
const page = (title, published, modified, body = '') => `<html><head><title>${title}</title>
<link rel="canonical" href="https://theatre.reviews/reviews-roundup/x-reviews/" />
<meta property="article:published_time" content="${published}T12:00:00+00:00" />
<meta property="article:modified_time" content="${modified || published}T12:00:00+00:00" />
</head><body>${body}</body></html>`;

const transfer = { title: '1536', previewsStartDate: '2026-05-02', openingDate: '2026-05-12', closingDate: '2026-08-01' };
const oldRun = { id: 'h', title: 'How The Other Half Loves', category: 'west-end', openingDate: '2016-03-31', closingDate: '2016-06-25' };
const revival = page('Theatre reviews roundup: How The Other Half Loves', '2026-08-14');

test('accepts the 1536 transfer page: published for the first house, updated for this one', () => {
  const html = page('Theatre Reviews Roundup: 1536 in the West End', '2025-05-18', '2026-05-16');
  assert.equal(checkTheatreReviewsPage(html, transfer).ok, true);
});

test('the shared archive guard refuses a later revival filed under an old run', () => {
  const v = checkArchiveCategory(revival, oldRun);
  assert.equal(v.ok, false);
  assert.match(v.reason, /outside this run/);
});

test('accepts a page dated in an earlier run of the same production', () => {
  const show = { openingDate: '2025-09-26', closingDate: '2025-11-29', priorRuns: [{ openingDate: '2025-03-06', closingDate: '2025-04-12' }] };
  assert.equal(checkTheatreReviewsPage(page('Punch at Young Vic', '2025-03-09'), show).ok, true);
});

test('keeps a later transfer page that reprints this run under a year heading', () => {
  const show = { openingDate: '2024-01-31', closingDate: '2024-03-16' };
  const html = page('Reviews Roundup: Till The Stars Come Down', '2025-01-06', '2025-07-13', '<h2>2024 reviews of Dorfman premiere</h2>');
  assert.equal(checkTheatreReviewsPage(html, show).ok, true);
});

test('a closing date on opening night does not end the run', () => {
  const show = { openingDate: '2021-12-12', closingDate: '2021-12-12' };
  assert.equal(checkTheatreReviewsPage(page('Cabaret', '2025-09-06'), show).ok, true);
});

test('leaves pages of other sources alone', () => {
  const other = revival.replace('https://theatre.reviews/', 'https://example.com/');
  assert.equal(checkTheatreReviewsPage(other, oldRun).ok, true);
});
