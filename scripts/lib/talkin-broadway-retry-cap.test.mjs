// BRO-9801: Bright Data spend. (1) Talkin' Broadway Off-Broadway guessing stops once the dated candidate pages are
// a week past opening. (2) theatre.reviews round-up 404s (direct or relayed by Scrapingdog) end the chain instead of
// paying Bright Data for the same "Page not found". (3) StubHub goes to prepaid Scrapingdog first.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
const require = createRequire(import.meta.url);
const { shouldAttemptTb, tbObCandidatesExpired, OB_CANDIDATE_WINDOW_DAYS } = require('./tb-direct-backoff.js');
const ff = require('./free-first-fetch.js');
const { getSkippedTiers } = require('./domain-tier-skip.js');
const { STUBHUB_FETCH_TIERS } = require('./stubhub-redirect-guard.js');

const DAY = 86400000;
const at = (iso) => Date.parse(iso);

test('Off-Broadway candidates expire a week after opening; Broadway, undated and bad dates never do', () => {
  assert.equal(OB_CANDIDATE_WINDOW_DAYS, 7);
  const show = { id: 'x-off-broadway-2026', openingDate: '2026-12-05' };
  assert.equal(tbObCandidatesExpired(show, true, at('2026-12-12T23:59:00Z')), false, 'opening+7 still guessed');
  assert.equal(tbObCandidatesExpired(show, true, at('2026-12-13T00:01:00Z')), true, 'opening+8 stops');
  assert.equal(tbObCandidatesExpired(show, true, at('2026-12-06T12:00:00Z')), false, 'opening week');
  assert.equal(tbObCandidatesExpired(show, false, at('2027-03-01T00:00:00Z')), false, 'Broadway title urls never capped');
  assert.equal(tbObCandidatesExpired({ openingDate: null }, true, at('2027-03-01T00:00:00Z')), false);
  assert.equal(tbObCandidatesExpired({ openingDate: 'TBA' }, true, at('2027-03-01T00:00:00Z')), false);
  assert.equal(tbObCandidatesExpired(null, true), false);
  assert.equal(tbObCandidatesExpired({ openingDate: '2026-12-05T19:00:00-05:00' }, true, at('2026-12-13T00:01:00Z')), true, 'datetime openingDate');
});

test('an expired Off-Broadway show is capped even with zero misses; force (explicit url / --force-serp) still attempts', () => {
  const fresh = { misses: 0, lastAttemptAt: null };
  const capped = shouldAttemptTb(fresh, { obCandidatesExpired: true });
  assert.equal(capped.attempt, false);
  assert.equal(capped.capped, true);
  assert.equal(shouldAttemptTb(fresh, { obCandidatesExpired: true, force: true }).attempt, true);
  // Not expired: the existing back-off schedule is unchanged.
  assert.equal(shouldAttemptTb(fresh, {}).attempt, true);
  const recent = { misses: 12, lastAttemptAt: new Date(at('2026-12-20T10:00:00Z')).toISOString() };
  assert.equal(shouldAttemptTb(recent, { nowMs: at('2026-12-20T10:20:00Z') }).attempt, false);
  assert.equal(shouldAttemptTb(recent, { nowMs: at('2026-12-20T11:01:00Z') }).attempt, true);
});

test('the poller wires the cap into its TB gate', () => {
  const src = readFileSync(new URL('../opening-night-poller.js', import.meta.url), 'utf8');
  assert.match(src, /shouldAttemptTb\(priorTb, \{[^}]*obCandidatesExpired: tbObCandidatesExpired\(show, isOffBroadway\)/);
});

const TR_404 = '<html><head><title>Page not found - Theatre Reviews with Paul Seven</title></head><body>Nothing here</body></html>';
const TR_ROUNDUP = '<html><head><title>Theatre reviews roundup: One Day at the Garrick</title></head><body>★★★★ The Guardian</body></html>';

test('theatre.reviews direct 404: only the site\'s own Page-not-found for a round-up slug is terminal', () => {
  assert.equal(ff.theatreReviewsDirectNotFound('/reviews-roundup/x-reviews/', 404, TR_404), true);
  assert.equal(ff.theatreReviewsDirectNotFound('/reviews-roundup/x-reviews/', 403, TR_404), false, '403 block');
  assert.equal(ff.theatreReviewsDirectNotFound('/reviews-roundup/x-reviews/', 404, '<html>Just a moment...</html>'), false);
  assert.equal(ff.theatreReviewsDirectNotFound('/reviews-roundup/x-reviews/', 404, TR_404.replace('</html>', '')), false, 'truncated');
  assert.equal(ff.theatreReviewsDirectNotFound('/category/reviews-roundup/', 404, TR_404), false, 'listing path');
  assert.equal(ff.theatreReviewsDirectNotFound('/reviews-roundup/x/', 404, TR_ROUNDUP.replace('<title>Theatre reviews roundup: One Day at the Garrick', '<title>Page not found - Theatre Reviews')), false, 'stars present');
  assert.equal(ff.theatreReviewsDirectAcceptable('/reviews-roundup/one-day-garrick-reviews/', 200, TR_ROUNDUP), true);
});

test('Scrapingdog 404 is terminal only for theatre.reviews round-up slugs', () => {
  const sd404 = 'Scrapingdog HTTP 404: {"message":"This URL does not exist or the url is wrong."}';
  assert.equal(ff.scrapingdogRoundupNotFound('theatre.reviews', '/reviews-roundup/x-reviews/', sd404), true);
  assert.equal(ff.scrapingdogRoundupNotFound('www.theatre.reviews', '/reviews-roundup/x-reviews/', sd404), true);
  assert.equal(ff.scrapingdogRoundupNotFound('theatre.reviews', '/wp-json/wp/v2/posts', sd404), false);
  assert.equal(ff.scrapingdogRoundupNotFound('didtheylikeit.com', '/reviews-roundup/x/', sd404), false);
  assert.equal(ff.scrapingdogRoundupNotFound('theatre.reviews', '/reviews-roundup/x/', 'Scrapingdog HTTP 403: blocked'), false);
  assert.equal(ff.scrapingdogRoundupNotFound('theatre.reviews', '/reviews-roundup/x/', 'Scrapingdog HTTP 500: Something went wrong'), false);
  assert.equal(ff.scrapingdogRoundupNotFound('theatre.reviews', '/reviews-roundup/x/', 'Scrapingdog request timeout'), false);
  assert.equal(ff.scrapingdogRoundupNotFound('theatre.reviews', '/reviews-roundup/x/', undefined), false);
});

test('scraper.js returns the not-found answer instead of falling through to Bright Data', () => {
  const src = readFileSync(new URL('./scraper.js', import.meta.url), 'utf8');
  assert.match(src, /scrapingdogRoundupNotFound\(hostname, sdPath, lastError && lastError\.message\)/);
  assert.match(src, /if \(raw && raw\.notFound\) return raw;/);
  assert.match(src, /theatreReviewsDirectNotFound\(requestedUrl\.pathname, response\.status, content\)/);
});

test('routing: Scrapingdog is no longer skipped on theatre.reviews; StubHub tries Scrapingdog before Bright Data', () => {
  const config = require('../config/domain-tier-skip.json');
  assert.equal(getSkippedTiers(config, 'theatre.reviews').has('scrapingdog'), false);
  assert.deepEqual(STUBHUB_FETCH_TIERS, ['scrapingdog', 'brightdata']);
});
