import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
const require = createRequire(import.meta.url);
const h = require("./bww-hub-city.js");
const { hubCityMatchesShow } = h;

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
test('BRO-10343: the Norfolk hub covers Virginia and the Perth hub is Australia', () => {
  const at = (hub, city) => h.hubCityMatchesShow(`https://www.broadwayworld.com/${hub}/article/x`, { market: 'regional', city }).verdict;
  assert.equal(at('norfolk', 'richmond-va'), 'match');
  assert.equal(at('norfolk', 'boston-ma'), 'mismatch');
  assert.equal(at('perth', 'perth-au'), 'match');
  assert.equal(at('perth', 'dundee-uk'), 'mismatch');
});
test('BRO-10359: every US state has a hub row, a new hub covers its neighbours, and none replaces a hand-made row', () => {
  const rows = Object.values(h.HUB_REGIONS);
  for (const st of h.US_STATES) assert.ok(rows.some((r) => r[0] === st) || ['DC', 'NH', 'CT', 'DE', 'HI', 'ME', 'NJ', 'RI'].includes(st), `${st} has no hub of its own`);
  assert.deepEqual(h.HUB_REGIONS.boston, ['MA', 'NH', 'RI', 'CT', 'ME', 'VT']);
  for (const hub of Object.keys(h.OTHER_HUBS)) assert.deepEqual(h.HUB_REGIONS[hub], h.OTHER_HUBS[hub], hub);
  const at = (hub, city) => h.hubCityMatchesShow(`https://www.broadwayworld.com/${hub}/article/x-20261201`, { market: 'regional', city }).verdict;
  assert.equal(at('vermont', 'burlington-vt'), 'match');
  assert.equal(at('vermont', 'hanover-nh'), 'match');
  assert.equal(at('detroit', 'san-diego-ca'), 'mismatch');
  assert.equal(at('india', 'indianapolis-in'), 'mismatch');
  for (const [hub, city] of [['minnesota', 'winnipeg-mb'], ['montana', 'calgary-ab'], ['albany', 'montreal-qc'], ['montreal', 'burlington-vt'],
    ['montreal', 'ottawa-on'], ['winnipeg', 'grand-forks-nd'], ['halifax', 'fredericton-nb'], ['regina', 'bismarck-nd'], ['washington', 'arlington-va'],
    ['charleston', 'charleston-wv']]) assert.equal(at(hub, city), 'match', `${hub} -> ${city}`);
  // A code abroad must never read as one of our states or provinces (BRO-8815).
  for (const hub of ['india', 'netherlands', 'israel', 'argentina', 'indonesia', 'wales', 'adelaide', 'france', 'turkey']) {
    for (const city of ['indianapolis-in', 'wilmington-de', 'st-johns-nl', 'little-rock-ar', 'chicago-il', 'boise-id']) assert.equal(at(hub, city), 'mismatch', `${hub} -> ${city}`);
  }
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
test('Critics at Large reviews New England from Massachusetts: not flagged, and an old flag is lifted (BRO-10446)', () => {
  const show = { market: 'regional', city: 'ogunquit-me', venue: 'Ogunquit Playhouse, Ogunquit, ME' };
  const url = 'https://www.criticsatlarge.ca/2026/10/small-town-no-way-out.html';
  assert.equal(h.shouldFlagWrongCityHub({ url }, show).flag, false);
  assert.equal(h.shouldReleaseWrongCityHub({ url, wrongProduction: true, wrongProductionReason: 'wrong_city_hub' }, show), true);
  assert.equal(h.shouldReleaseWrongCityHub({ url: 'https://12thnight.ca/x', wrongProduction: true, wrongProductionReason: 'wrong_city_hub' }, show), false);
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

// BRO-8815: germany was first added as ['DE'], which is Delaware: a Wilmington, DE show holding a /germany/
// review read as a match and shouldReleaseWrongCityHub would lift its flag. Class guard: no hub outside the
// US/Canada may use a code that showRegionCodes reads as a US state or Canadian province.
const NON_NORTH_AMERICAN_HUBS = ['westend', 'scotland', 'sydney', 'uk-regional', 'australia-melbourne', 'new-zealand', 'south-africa', 'philippines', 'japan', 'belgium', 'austria', 'germany', 'singapore', 'sweden'];
test('non-North-American hubs never use a code that a US state or Canadian province slug produces', () => {
  for (const hub of NON_NORTH_AMERICAN_HUBS) {
    assert.ok(h.HUB_REGIONS[hub], `${hub} has a row`);
    for (const code of h.HUB_REGIONS[hub]) {
      if (code === 'GB' || code === 'AU') continue; // country codes showRegionCodes emits on purpose
      const read = h.showRegionCodes({ city: `somewhere-${code.toLowerCase()}`, venue: `Theatre, ${code}` });
      assert.deepEqual(read, [], `${hub}: ${code} is read as a US/Canadian region`);
    }
  }
});
test('a /germany/ review on a Delaware or Boston regional show is a mismatch, never a match', () => {
  const G = 'https://www.broadwayworld.com/germany/article/Review-DISNEYS-THE-LION-KING-at-Stage-Theater-im-Hafen-20261203';
  assert.equal(h.hubCityMatchesShow(G, { market: 'regional', city: 'wilmington-de', venue: 'The Playhouse, Wilmington, DE' }).verdict, 'mismatch');
  assert.equal(h.hubCityMatchesShow(G, watertown).verdict, 'mismatch');
  const flagged = { url: G, wrongProduction: true, wrongProductionReason: h.WRONG_CITY_HUB_REASON };
  assert.equal(h.shouldReleaseWrongCityHub(flagged, { market: 'regional', city: 'wilmington-de' }), false);
});

// BRO-9440: country-code outlet domains are a second "where was this published" source.
const cottage = { id: 'the-cottage-regional-2026', market: 'regional', category: 'regional', city: 'san-diego-ca', venue: 'North Coast Repertory Theatre, Solana Beach, CA' };
test('a .ca / .co.uk outlet on a US regional show is a mismatch (12thNight Teatro Live!, Telegraph RSC)', () => {
  const v = hubCityMatchesShow('https://12thnight.ca/2026/11/15/the-cottage-opens-the-teatro-live-season-a-review/', cottage);
  assert.equal(v.verdict, 'mismatch');
  assert.equal(v.source, 'country-domain');
  assert.equal(hubCityMatchesShow('https://www.telegraph.co.uk/theatre/what-to-see/julius-caesar-rsc-review/', { market: 'regional', city: 'san-francisco-ca', venue: 'Marin Shakespeare Company, San Rafael, CA' }).verdict, 'mismatch');
  const f = h.shouldFlagWrongCityHub({ url: 'https://colinthomas.ca/wonderful-life' }, { market: 'regional', city: 'los-angeles-ca', venue: 'Ruskin Group Theatre, Santa Monica, CA' });
  assert.equal(f.flag, true);
  assert.match(f.detail, /^Outlet domain \.ca publishes from AB\//);
});
test('country-code domains match their own country and stay silent elsewhere', () => {
    // Border metros: a Canadian critic at a Seattle or Buffalo show is no verdict against them.
  assert.equal(hubCityMatchesShow('https://example.ca/x', { market: 'regional', city: 'seattle-wa' }).verdict, 'match');
  assert.equal(hubCityMatchesShow('https://example.ca/x', { market: 'regional', city: 'buffalo-ny' }).verdict, 'match');
  // California (state code CA) is not Canada.
  assert.equal(hubCityMatchesShow('https://example.ca/x', { market: 'regional', city: 'oakland-ca' }).verdict, 'mismatch');
  assert.equal(hubCityMatchesShow('https://www.latimes.com/x', cottage).verdict, 'unknown');
  assert.equal(hubCityMatchesShow('https://example.us/x', cottage).verdict, 'unknown');
  // Non-US shows get no country-domain verdict (a UK critic in Toronto, a Canadian critic in Glasgow).
  assert.equal(hubCityMatchesShow('https://www.telegraph.co.uk/x', { market: 'regional', city: 'toronto-on' }).verdict, 'unknown');
  assert.equal(hubCityMatchesShow('https://example.ca/x', { market: 'regional', city: 'glasgow-uk' }).verdict, 'unknown');
  assert.equal(hubCityMatchesShow('https://www.theage.com.au/x', { market: 'regional', venue: 'Her Majesty\'s Theatre' }).verdict, 'unknown');
  assert.equal(hubCityMatchesShow('https://12thnight.ca/x', { ...cottage, market: 'tour', category: 'tour' }).verdict, 'unknown');
  assert.equal(h.urlCountryTld('not a url'), null);
  assert.equal(hubCityMatchesShow('https://www.theamerican.co.uk/pr/ft-The-Last-Victorian-at-Washington-Stage-Guild', { market: 'regional', city: 'washington-dc', venue: 'Washington Stage Guild, Washington, DC' }).verdict, 'unknown');
});

test('BRO-9771: a /uk-reviews/ path on a .com outlet is a UK signal (Plays To See London review on a San Diego show)', () => {
  const show = { market: 'regional', city: 'san-diego-ca', venue: 'Cygnet Theatre, San Diego, CA' };
  assert.equal(hubCityMatchesShow('https://playstosee.com/reviews/uk-reviews/london/a-christmas-carol-12/', show).verdict, 'mismatch');
  assert.equal(hubCityMatchesShow('https://playstosee.com/reviews/a-christmas-carol-11/', show).verdict, 'unknown');
  assert.equal(hubCityMatchesShow('https://example.com/uk-reviews/x', show).verdict, 'unknown', 'publisher-specific, not any host');
  assert.equal(hubCityMatchesShow('https://www.theamerican.co.uk/uk-reviews/x', show).verdict, 'unknown', 'US-coverage exemption wins');
});

test('BRO-10073: a UK tour with no city slug is still GB, so an overseas hub reads as a mismatch', () => {
  const show = { category: 'regional', venue: 'New Wimbledon Theatre, London (UK and Ireland Tour)' };
  const at = (hub) => h.hubCityMatchesShow(`https://www.broadwayworld.com/${hub}/article/Review-X-20260101`, show).verdict;
  assert.equal(at('singapore'), 'mismatch');
  assert.equal(at('ft-myers-naples'), 'mismatch');
  assert.equal(at('uk-regional'), 'match');
  assert.equal(at('ireland'), 'match');
});
