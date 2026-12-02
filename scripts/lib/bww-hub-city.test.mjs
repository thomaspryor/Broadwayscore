import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
const require = createRequire(import.meta.url);
const h = require("./bww-hub-city.js");
const { hubCityMatchesShow, HUB_REGIONS, TOPICAL_HUBS } = h;

const watertown = { id: 'dracula-a-comedy-of-terrors-regional-2026', market: 'regional', category: 'regional', city: 'boston-ma', venue: 'Mosesian Center for the Arts, Watertown, MA' };
const PS = 'https://www.broadwayworld.com/palm-springs/article/Review-DRACULA-20261029';
const BOS = 'https://www.broadwayworld.com/boston/article/Review-DRACULA-20261029';

test('bwwHubCity reads the hub segment of article urls only', () => {
  assert.equal(h.bwwHubCity(PS), 'palm-springs');
  assert.equal(h.bwwHubCity('https://broadwayworld.com/boston/article/x'), 'boston');
  assert.equal(h.bwwHubCity('https://www.broadwayworld.com/article/x'), null);
  assert.equal(h.bwwHubCity('https://www.nytimes.com/boston/article/x'), null);
  assert.equal(h.bwwHubCity(null), null);
});
test('Watertown row + /palm-springs/ url is a mismatch; its own hub is a match', () => {
  assert.equal(h.hubCityMatchesShow(PS, watertown).verdict, 'mismatch');
  assert.equal(h.hubCityMatchesShow(BOS, watertown).verdict, 'match');
});
test('hub is a coverage region: Old Globe on the LA hub and Lenox on Boston are fine', () => {
  assert.equal(h.hubCityMatchesShow('https://www.broadwayworld.com/los-angeles/article/x', { market: 'regional', city: 'san-diego-ca', venue: 'Old Globe, San Diego, CA' }).verdict, 'match');
  assert.equal(h.hubCityMatchesShow('https://www.broadwayworld.com/boston/article/x', { market: 'regional', city: 'lenox-ma' }).verdict, 'match');
});
test('no verdict for unknown hub, unknown show city, topical hub or a non-regional show', () => {
  assert.equal(h.hubCityMatchesShow('https://www.broadwayworld.com/zzz-new-hub/article/x', watertown).verdict, 'unknown');
  assert.equal(h.hubCityMatchesShow(PS, { market: 'regional', venue: 'Somewhere Theatre' }).verdict, 'unknown');
  assert.equal(h.hubCityMatchesShow('https://www.broadwayworld.com/off-broadway/article/x', watertown).verdict, 'unknown');
  assert.equal(h.hubCityMatchesShow(PS, { ...watertown, market: 'broadway', category: 'broadway' }).verdict, 'unknown');
});
test('UK and venue-text fallbacks', () => {
  assert.equal(h.showRegionCode({ city: 'glasgow-uk' }), 'GB');
  assert.equal(h.showRegionCode({ venue: 'Gem Theatre, Garden Grove, CA' }), 'CA');
  assert.equal(h.hubCityMatchesShow('https://www.broadwayworld.com/omaha/article/x', { market: 'regional', city: 'dundee-uk' }).verdict, 'mismatch');
  assert.equal(h.hubCityMatchesShow('https://www.broadwayworld.com/scotland/article/x', { market: 'regional', city: 'dundee-uk' }).verdict, 'match');
});
test('shouldFlagWrongCityHub flags a mismatch and honors human clears', () => {
  const d = { url: PS, showId: watertown.id };
  const r = h.shouldFlagWrongCityHub(d, watertown);
  assert.equal(r.flag, true);
  assert.match(r.detail, /palm-springs/);
  assert.equal(h.shouldFlagWrongCityHub({ ...d, humanReviewedWrongProduction: false }, watertown).flag, false);
  assert.equal(h.shouldFlagWrongCityHub({ ...d, wrongProductionManualClear: true }, watertown).flag, false);
  assert.equal(h.shouldFlagWrongCityHub({ ...d, wrongProductionOverride: true }, watertown).flag, false);
  assert.equal(h.shouldFlagWrongCityHub({ ...d, wrongProduction: true }, watertown).flag, false);
  assert.equal(h.shouldFlagWrongCityHub({ url: BOS }, watertown).flag, false);
});
test('shouldReleaseWrongCityHub lifts only our own flag after the show city is corrected', () => {
  const d = { url: PS, wrongProduction: true, wrongProductionReason: h.WRONG_CITY_HUB_REASON };
  assert.equal(h.shouldReleaseWrongCityHub(d, watertown), false); // still a mismatch
  assert.equal(h.shouldReleaseWrongCityHub(d, { ...watertown, city: 'palm-springs-ca' }), true);
  assert.equal(h.shouldReleaseWrongCityHub({ ...d, humanReviewedWrongProduction: true }, { ...watertown, city: 'palm-springs-ca' }), false);
  assert.equal(h.shouldReleaseWrongCityHub({ ...d, wrongProductionReason: 'other' }, { ...watertown, city: 'palm-springs-ca' }), false);
});
test('release keeps the flag when the verdict is unknown (missing show record)', () => {
  const d = { url: PS, wrongProduction: true, wrongProductionReason: h.WRONG_CITY_HUB_REASON };
  assert.equal(h.shouldReleaseWrongCityHub(d, null), false);
  assert.equal(h.shouldReleaseWrongCityHub(d, { market: 'regional' }), false);
});
test('slug and venue disagree: either inside the hub region is a match (Arlington VA under washington-dc)', () => {
  const s = { market: 'regional', city: 'washington-dc', venue: 'Signature Theatre, Arlington, VA' };
  assert.deepEqual(h.showRegionCodes(s), ['DC', 'VA']);
  assert.equal(h.hubCityMatchesShow('https://www.broadwayworld.com/baltimore/article/x', s).verdict, 'match'); // DC
  assert.equal(h.hubCityMatchesShow('https://www.broadwayworld.com/seattle/article/x', s).verdict, 'mismatch');
});
test('stored-flag protections: behavior, and a corrected URL clears the flag', () => {
  const R = h.WRONG_CITY_HUB_REASON;
  const flagged = { wrongProduction: true, wrongProductionReason: R };
  const { shouldPreserveExclusionFlagsOnUrlRecovery } = require('./wrong-production-autoclear.js');
  assert.equal(shouldPreserveExclusionFlagsOnUrlRecovery(flagged).wrongProduction, false); // URL fixed => flag may clear
  assert.equal(require('./review-guards.js').isLikelyStaleWrongProduction({ ...flagged, url: PS }, {}), false);
  assert.match(fs.readFileSync(new URL('./stale-flag-neutralization.js', import.meta.url), 'utf8'), /Wrong-city hub guard/);
  // a hub-less corrected URL is 'unknown', so the guard never re-flags it
  assert.equal(h.shouldFlagWrongCityHub({ url: 'https://example.com/review' }, watertown).flag, false);
});
test('auditHubMismatches reports only unguarded rows', () => {
  const rows = [{ showId: watertown.id, url: PS }, { showId: watertown.id, url: PS, wrongProduction: true }, { showId: watertown.id, url: BOS }];
  assert.equal(h.auditHubMismatches(rows, [watertown]).length, 1);
});
test('wiring: collect and rebuild both call the real helper', () => {
  const c = fs.readFileSync(new URL('../collect-review-texts.js', import.meta.url), 'utf8');
  const r = fs.readFileSync(new URL('../rebuild-all-reviews.js', import.meta.url), 'utf8');
  for (const [name, src] of [['collect', c], ['rebuild', r]]) assert.match(src, /bww-hub-city/, `${name} must require bww-hub-city`);
  assert.match(c, /shouldFlagWrongCityHub/);
  assert.match(r, /shouldFlagWrongCityHub/);
  assert.match(r, /shouldReleaseWrongCityHub/);
});

// BRO-8643: /new-hampshire/ had no HUB_REGIONS row, so a Seacoast Rep (Portsmouth, NH) review got "unknown"
// and scored on two San Diego-area pages. Every hub our review corpus contains must have a verdict.
test('BRO-8643: new-hampshire hub on a San Diego show is a mismatch', () => {
  const show = { id: 'a-christmas-carol-regional-2026', category: 'regional', market: 'regional', city: 'san-diego-ca', venue: 'Cygnet Theatre, San Diego, CA' };
  const url = 'https://www.broadwayworld.com/new-hampshire/article/Review-A-CHRISTMAS-CAROL-THE-MUSICAL-at-Seacoast-Repertory-Theatre-20261128';
  assert.equal(hubCityMatchesShow(url, show).verdict, 'mismatch');
  assert.equal(hubCityMatchesShow(url, { ...show, city: 'portsmouth-nh', venue: 'Seacoast Repertory Theatre, Portsmouth, NH' }).verdict, 'match');
});

test('BRO-8643: every BWW hub in the review corpus has a HUB_REGIONS row or is topical', (t) => {
  const fs = require('fs');
  const path = require('path');
  const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..', '..', 'data', 'review-texts');
  if (!fs.existsSync(root)) { t.skip('review-texts not present (worktree / CI without private data)'); return; }
  const hubs = new Set();
  for (const d of fs.readdirSync(root)) {
    let files; try { files = fs.readdirSync(path.join(root, d)); } catch { continue; }
    for (const f of files) {
      if (!f.endsWith('.json')) continue;
      let txt; try { txt = fs.readFileSync(path.join(root, d, f), 'utf8'); } catch { continue; }
      for (const m of txt.matchAll(/broadwayworld\.com\/([a-z0-9-]+)\/article\//gi)) hubs.add(m[1].toLowerCase());
    }
  }
  const missing = [...hubs].filter((h) => !HUB_REGIONS[h] && !TOPICAL_HUBS.has(h)).sort();
  assert.deepEqual(missing, [], `BWW hubs with no region row (add to HUB_REGIONS or TOPICAL_HUBS): ${missing.join(', ')}`);
});
