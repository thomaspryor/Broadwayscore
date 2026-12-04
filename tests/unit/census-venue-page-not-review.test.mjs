// LIVE-DATA-LANE: reads data/outlet-registry.json (via resolveOutletFromUrl). Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
// Run: node --test tests/unit/census-venue-page-not-review.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

// BRO-8241: Playbill's Verdict for Imitation of Life (2026-12-03) had no reviews yet and linked The Shed's program
// page. The census counted "theshedorg" as a review the site lacked, so the lane watchdog judged the lane stuck
// (live 0 of census 1), released its lease and sent the Off-Broadway night to the slow path.

const { unionCensus, parsePlaybillVerdict, isNonReviewCensusUrl } = require('../../scripts/lib/review-census.js');

// Shape of the real archived page: an article that names the venue with a link and cites no review yet.
const PLAYBILL_NO_REVIEWS_YET = `<html><body><article>
  <p>Imitation of Life, a new adaptation, opens December 3 at
     <a href="https://www.theshed.org/program/519-imitation-of-life">The Shed</a>.
     Tickets at <a href="http://theshed.org/imitationoflife">theshed.org</a>.</p>
</article></body></html>`;

test('a Playbill page that links only the venue yields an empty census', () => {
  const rows = parsePlaybillVerdict(PLAYBILL_NO_REVIEWS_YET, 'imitation-of-life-off-broadway-2026');
  const census = unionCensus([{ source: 'playbill-verdict', reviews: rows }]);
  assert.deepEqual(census.entries.map((e) => e.outletId), [], 'the venue page is not a review');
  assert.equal(census.count, 0);
});

test('venue, box-office and tracking URLs are non-review census URLs', () => {
  for (const u of [
    'https://www.theshed.org/program/519-imitation-of-life',
    'https://atlantictheater.org/production/grief-camp/',
    'https://www.metopera.org/season/2026-27-season/lincoln-in-the-bardo/',
    'https://www.nytw.org/show/my-joy-is-heavy/',
    'https://ci.ovationtix.com/33875/production/1255889',
  ]) assert.equal(isNonReviewCensusUrl(u), true, u);
});

test('real critics on .org hosts and old AP review URLs stay in the census', () => {
  for (const u of [
    'https://dctheaterarts.org/2026/03/01/healing-through-connection-in-night-side-songs-off-broadway-at-lincoln-center/',
    'https://www.4columns.org/cote-david/mcneal',
    'http://www.wnyc.org/story/heisenberg-review/',
    'http://bigstory.ap.org/article/review-lady-wails-soulful-janis-joplin-show',
    'https://www.nytimes.com/2026/12/04/theater/imitation-of-life-review.html',
    'https://nystagereview.com/2026/12/03/kilgallen/',
  ]) assert.equal(isNonReviewCensusUrl(u), false, u);
  const census = unionCensus([{ source: 'playbill-verdict', reviews: [
    { outlet: 'DC Theater Arts', critic: 'Deb Miller', url: 'https://dctheaterarts.org/2026/03/01/healing-through-connection/' },
    { outlet: 'The Shed', critic: 'Unknown', url: 'https://www.theshed.org/program/519-imitation-of-life' },
  ] }]);
  assert.equal(census.count, 1);
  assert.equal(census.entries[0].outletId, 'dc-theater-arts');
});

test('a row keeps its review when only one of its URLs is a venue page', () => {
  const census = unionCensus([{ source: 'bww-roundup', reviews: [
    { outlet: 'New York Stage Review', critic: 'X', url: 'https://www.theshed.org/program/519-imitation-of-life',
      urls: ['https://www.theshed.org/program/519-imitation-of-life', 'https://nystagereview.com/2026/12/03/imitation-of-life/'] },
  ] }]);
  assert.equal(census.count, 1);
});

test('rows with no URL (byline-only roundup rows) are untouched', () => {
  const census = unionCensus([{ source: 'bww-roundup', reviews: [{ outlet: 'Vulture', critic: 'Sara Holdren' }] }]);
  assert.equal(census.count, 1);
});

test('a venue page with a reviews tag or a previews path is still not a review', () => {
  assert.equal(isNonReviewCensusUrl('https://www.theshed.org/program/519-imitation-of-life?utm_campaign=reviews'), true);
  assert.equal(isNonReviewCensusUrl('https://atlantictheater.org/previews/grief-camp/'), true);
  assert.equal(isNonReviewCensusUrl('http://hosted.ap.org/dynamic/stories/U/US_THEATER_REVIEW_SYLVIA'), false);
});

test('url and urls are judged together: a real review URL in either keeps the row', () => {
  const census = unionCensus([{ source: 'bww-roundup', reviews: [
    { outlet: 'The New York Times', critic: 'X', url: 'https://www.nytimes.com/2026/12/04/theater/imitation-of-life-review.html',
      urls: ['https://www.theshed.org/program/519-imitation-of-life'] },
  ] }]);
  assert.equal(census.count, 1);
});

test('a row whose source set an outletId is still dropped when its only URL is a venue page', () => {
  const census = unionCensus([{ source: 'theatre-reviews', reviews: [
    { outlet: 'Some Outlet', outletId: 'some-outlet', critic: 'X', url: 'https://www.nytw.org/show/my-joy-is-heavy/' },
  ] }]);
  assert.equal(census.count, 0);
});

test('archive.org copies are judged by the page they archived; AP wire URLs are reviews', () => {
  assert.equal(isNonReviewCensusUrl('https://web.archive.org/web/20241101000000/https://www.theshed.org/program/519-imitation-of-life'), true);
  assert.equal(isNonReviewCensusUrl('https://web.archive.org/web/20121108174124/http://www.villagevoice.com/2000-04-11/theater/not-right-triangles/'), false);
  assert.equal(isNonReviewCensusUrl('https://bigstory.ap.org/urn:publicid:ap.org:49e1de5c3df24c2483d05bb6ef7c85eb'), false);
});
