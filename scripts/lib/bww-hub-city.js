'use strict';

/**
 * BRO-8473: wrong-city guard for BroadwayWorld regional reviews.
 *
 * A BWW review URL carries the city hub that published it
 * (broadwayworld.com/<hub>/article/...). A regional show in Watertown, MA that holds a
 * /palm-springs/ review is holding another production's review. The hub is a coverage
 * REGION, not a strict city (BWW Boston covers Lenox and Pittsfield, BWW Los Angeles
 * reviews the Old Globe in San Diego), so the verdict is made at state/country level:
 * `mismatch` only when both sides are known and the show's region is outside every region
 * the hub covers. Unknown hub, unknown show region or a non-regional show = `unknown`
 * (no verdict, never a flag).
 *
 * Pure: no I/O. Wired into collect-review-texts.js (ingest flag) and rebuild-all-reviews.js
 * (flag + release); `node scripts/lib/bww-hub-city.js` audits reviews.json (--help).
 */

const WRONG_CITY_HUB_REASON = 'wrong_city_hub';

const { isUkTourVenue } = require('./market-label');
const US_STATES = new Set('AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY'.split(' '));
const CA_PROVINCES = new Set('AB BC MB NB NL NS ON PE QC SK'.split(' '));
const SLUG_COUNTRY = { uk: 'GB', au: 'AU', nsw: 'AU', vic: 'AU', qld: 'AU' };

/**
 * BWW hub segment -> the regions (US state, Canadian province, GB, AU) its coverage legitimately spans.
 * Border metros list their neighbours. Hubs missing from this table (and the topical hubs below) give no verdict.
 */
const HUB_REGIONS = Object.freeze({
  chicago: ['IL', 'WI', 'IN', 'MI'], boston: ['MA', 'NH', 'RI', 'CT', 'ME', 'VT'], 'san-diego': ['CA'], 'los-angeles': ['CA'],
  'san-francisco': ['CA'], sacramento: ['CA'], 'thousand-oaks': ['CA'], 'palm-springs': ['CA'],
  'washington-dc': ['DC', 'MD', 'VA'], baltimore: ['MD', 'DC'], philadelphia: ['PA', 'NJ', 'DE'], 'central-pa': ['PA'], pittsburgh: ['PA'],
  'new-jersey': ['NJ', 'NY', 'PA'], 'central-new-york': ['NY'], buffalo: ['NY'], 'rhode-island': ['RI', 'MA', 'CT'],
  phoenix: ['AZ'], 'kansas-city': ['MO', 'KS'], jacksonville: ['FL'], tampa: ['FL'], orlando: ['FL'], sarasota: ['FL'],
  omaha: ['NE', 'IA'], cincinnati: ['OH', 'KY', 'IN'], columbus: ['OH', 'KY'], cleveland: ['OH', 'PA'], 'st-louis': ['MO', 'IL'],
  minneapolis: ['MN', 'WI'], appleton: ['WI'], madison: ['WI'], milwaukee: ['WI'], 'salt-lake-city': ['UT'],
  austin: ['TX'], houston: ['TX'], dallas: ['TX'], 'san-antonio': ['TX'], raleigh: ['NC'], charlotte: ['NC', 'SC'],
  'south-carolina': ['SC'], birmingham: ['AL'], indianapolis: ['IN'], 'little-rock': ['AR'], nashville: ['TN'],
  michigan: ['MI'], louisville: ['KY', 'IN'], memphis: ['TN', 'AR', 'MS'], portland: ['OR', 'ME'], seattle: ['WA', 'BC'],
  'sioux-falls': ['SD', 'IA', 'MN'], denver: ['CO'], 'des-moines': ['IA'], oklahoma: ['OK'], jackson: ['MS'],
  albuquerque: ['NM'], atlanta: ['GA'], 'new-orleans': ['LA'], wichita: ['KS'],
  vancouver: ['BC', 'WA'], calgary: ['AB'], edmonton: ['AB'], ottawa: ['ON'], toronto: ['ON', 'NY'],
  westend: ['GB'], scotland: ['GB'], sydney: ['AU'],
  // BRO-8643: hubs seen in our review corpus that had no row, so their reviews got no verdict. A Seacoast Rep
  // (Portsmouth, NH) /new-hampshire/ review then scored on San Diego's Christmas Carol and Vista's Mean Girls.
  // bww-hub-city.test.mjs fails when a corpus hub is missing from this table or TOPICAL_HUBS.
  'new-hampshire': ['NH', 'MA', 'ME', 'VT'], maine: ['ME', 'NH'], connecticut: ['CT', 'NY', 'MA', 'RI'],
  'long-island': ['NY'], brooklyn: ['NY'], hawaii: ['HI'], fargo: ['ND', 'MN'],
  'uk-regional': ['GB'], 'australia-melbourne': ['AU'], 'new-zealand': ['NZ'], 'south-africa': ['ZA'], philippines: ['PH'], japan: ['JP'],
  belgium: ['BE'], austria: ['AT'],
  // BRO-9375: corpus hubs with no row (Walnut Street Frozen /delaware/, Belfast Little Mermaid /ireland/).
  // 'DE' is Delaware here (US state); the Ireland hub spans Northern Ireland, so it lists GB as well as IE.
  delaware: ['DE', 'PA', 'NJ', 'MD'], ireland: ['IE', 'GB'],
  // BRO-8815: alpha-3, never 'DE' (that is Delaware in US_STATES: a Wilmington, DE show would read as a match
  // and release a wrong_city_hub flag). showRegionCodes never emits DEU, so this hub only ever says mismatch.
  germany: ['DEU'],
  // BRO-10073: hubs that arrived with the UK tour gathers (Miss Saigon in Gothenburg, Legally Blonde in
  // Singapore, 9 to 5 in Florida): each is another production, so on a UK tour row it must read as a mismatch.
  'ft-myers-naples': ['FL'], singapore: ['SG'], sweden: ['SE'],
  // BRO-10343: Hamilton at the Altria (Richmond, VA) and My Fair Lady at the Regal (Perth, Western Australia).
  norfolk: ['VA', 'NC'], perth: ['AU'],
});
// Topical hubs (a genre or a borough, not a place): never a city verdict.
const TOPICAL_HUBS = new Set(['off-broadway', 'off-off-broadway', 'cabaret', 'bwwtv', 'bwwdance', 'bwwopera']);

const HUB_URL_RE = /^https?:\/\/(?:www\.)?broadwayworld\.com\/([a-z0-9-]+)\/article\//i;

/** The BWW hub segment of a review URL ("palm-springs"), or null (not a BWW hub article URL). */
function bwwHubCity(url) {
  const m = HUB_URL_RE.exec(String(url || '').trim());
  return m ? m[1].toLowerCase() : null;
}

// BRO-9440: a country-code domain is where the outlet publishes from. A regional show in a US state (only US-staged
// shows are judged, see hubCityMatchesShow) holding a
// 12thnight.ca (Edmonton) or telegraph.co.uk (RSC Stratford) review is holding another production's review: the
// six such rows in the corpus (2026-12-19) were all wrong productions. Same verdict rules as a BWW hub: only a
// show whose region is known and outside the domain's country flags. .us/.com/.org and others give no verdict.
const CCTLD_REGIONS = Object.freeze({
  // Border metros, as HUB_REGIONS seattle/toronto/vancouver: Canadian critics review Seattle, Buffalo, Detroit.
  ca: [...CA_PROVINCES, 'WA', 'NY', 'MI'], uk: ['GB'], au: ['AU'], nz: ['NZ'], ie: ['IE', 'GB'],
});

// Country-code outlets that cover US productions on purpose (a magazine for Americans in Britain wrote up The Last
// Victorian at Washington Stage Guild): no country verdict. Found by the BRO-9440 dry run over all regional files.
const US_COVERAGE_CCTLD_HOSTS = new Set(['theamerican.co.uk']);

/** The country-code TLD of a review URL ("ca", "uk"), or null. */
function urlCountryTld(url) {
  let host;
  let pathname = '';
  try { const u = new URL(String(url || '').trim()); host = u.hostname.toLowerCase(); pathname = u.pathname.toLowerCase(); } catch { return null; }
  const bare = host.replace(/^www\./, '');
  if (US_COVERAGE_CCTLD_HOSTS.has(bare)) return null;
  // BRO-9771: Plays To See (.com) files its UK reviews under /reviews/uk-reviews/<city>/. Publisher-specific on purpose.
  if (bare === 'playstosee.com' && /^\/reviews\/uk-reviews\//.test(pathname)) return 'uk';
  const m = /\.([a-z]{2})$/.exec(host);
  return m && CCTLD_REGIONS[m[1]] ? m[1] : null;
}

/** Every region code the show's city slug and venue text name (they can disagree: slug washington-dc, venue Arlington, VA). */
function showRegionCodes(show) {
  const out = [];
  if (!show) return out;
  const slug = String(show.city || '').toLowerCase();
  const m = /-([a-z]{2,3})$/.exec(slug);
  if (m) {
    if (SLUG_COUNTRY[m[1]]) out.push(SLUG_COUNTRY[m[1]]);
    else if (US_STATES.has(m[1].toUpperCase()) || CA_PROVINCES.has(m[1].toUpperCase())) out.push(m[1].toUpperCase());
  }
  const t = /,\s*([A-Za-z]{2,3})\s*$/.exec(String(show.venue || ''));
  if (t) {
    const up = t[1].toUpperCase() === 'UK' ? 'GB' : t[1].toUpperCase();
    if ((up === 'GB' || US_STATES.has(up) || CA_PROVINCES.has(up)) && !out.includes(up)) out.push(up);
  }
  // A UK tour that opened outside the city hubs has no city slug, and its venue ends "(UK Tour)" (BRO-10073).
  if (!out.length && isUkTourVenue(show.venue)) out.push('GB');
  return out;
}
/** The primary region code (slug first), or null when it cannot be told. */
const showRegionCode = (show) => showRegionCodes(show)[0] || null;

const isRegional = (show) => !!show && (show.market === 'regional' || show.category === 'regional');

/**
 * @returns {{ verdict: 'match'|'mismatch'|'unknown', hub: string|null, hubRegions: string[]|null, showRegion: string|null }}
 */
function hubCityMatchesShow(url, show) {
  const bwwHub = bwwHubCity(url);
  const tld = bwwHub ? null : urlCountryTld(url);
  const hub = bwwHub || (tld ? `.${tld}` : null);
  const out = { verdict: 'unknown', hub, hubRegions: null, showRegion: null, source: bwwHub ? 'bww-hub' : tld ? 'country-domain' : null };
  if (!hub || !isRegional(show) || TOPICAL_HUBS.has(hub)) return out;
  const regions = bwwHub ? HUB_REGIONS[bwwHub] : CCTLD_REGIONS[tld];
  // A country domain only judges a US-staged show: a UK critic at a Toronto or Sydney production is ordinary
  // travel writing, and those markets have their own local press to cross-check (BRO-9440 review).
  const codes = bwwHub ? showRegionCodes(show) : showRegionCodes(show).filter((c) => US_STATES.has(c));
  if (!regions || !codes.length) return out;
  out.hubRegions = regions.slice();
  out.showRegion = codes.join('/');
  // Either the slug's or the venue's region inside the hub's coverage is enough: only a clear miss flags.
  out.verdict = codes.some((c) => regions.includes(c)) ? 'match' : 'mismatch';
  return out;
}

/** Human decisions the guard never overrides (same set shouldSkipWrongProductionAudit reads). */
function isHumanCleared(d) {
  return !!d && (require('./review-guards').humanClearsWrongProduction(d) || d.wrongProductionManualClear === true
    || d.wrongProductionOverride === true || d.allowCrossMarket === true);
}

/**
 * Should the ingest/rebuild flag this review file wrongProduction (reason wrong_city_hub)?
 * Honors humanReviewedWrongProduction / manual clears; a file already flagged is left alone.
 * @returns {{ flag: boolean, detail?: string, hub?: string }}
 */
function shouldFlagWrongCityHub(d, show) {
  if (!d || isHumanCleared(d) || d.wrongProduction === true) return { flag: false };
  const v = hubCityMatchesShow(d.url, show);
  if (v.verdict !== 'mismatch') return { flag: false };
  const where = v.source === 'country-domain' ? `Outlet domain ${v.hub} publishes from` : `BroadwayWorld ${v.hub} hub covers`;
  return { flag: true, hub: v.hub, detail: `${where} ${v.hubRegions.join('/')}, the show is staged in ${v.showRegion}` };
}

/** Lift our own flag once the hub and the show's region agree again (a corrected show city). Human decisions never. */
function shouldReleaseWrongCityHub(d, show) {
  if (!d || d.wrongProduction !== true || d.wrongProductionReason !== WRONG_CITY_HUB_REASON) return false;
  if (isHumanCleared(d) || d.humanReviewedWrongProduction !== undefined) return false;
  return hubCityMatchesShow(d.url, show).verdict === 'match'; // unknown (missing show/city) keeps the flag
}

/**
 * Audit review rows (reviews.json shape: { showId, url, wrongProduction? }) against shows.
 * `guarded(row)` says a row is already excluded; returns the unguarded mismatches.
 */
function auditHubMismatches(rows, shows, guarded = (r) => !!(r.excluded || r.wrongProduction || r.wrongShow)) {
  const byId = new Map(shows.map((s) => [s.id, s]));
  const out = [];
  for (const r of rows) {
    const v = hubCityMatchesShow(r.url, byId.get(r.showId));
    if (v.verdict === 'mismatch' && !guarded(r)) out.push({ showId: r.showId, url: r.url, hub: v.hub, hubRegions: v.hubRegions, showRegion: v.showRegion });
  }
  return out;
}

module.exports = { WRONG_CITY_HUB_REASON, HUB_REGIONS, CCTLD_REGIONS, TOPICAL_HUBS, bwwHubCity, urlCountryTld, showRegionCode, showRegionCodes, hubCityMatchesShow, shouldFlagWrongCityHub, shouldReleaseWrongCityHub, auditHubMismatches };

if (require.main === module) {
  const path = require('path');
  const fs = require('fs');
  if (process.argv.includes('--help')) { console.log('node scripts/lib/bww-hub-city.js [--reviews=<reviews.json>] [--shows=<shows.json>]\nLists included regional reviews whose BWW hub region (or country-code outlet domain) differs from the show region. Exit 1 when any.'); process.exit(0); }
  const arg = (n, d) => { const h = process.argv.slice(2).find((a) => a.startsWith(`--${n}=`)); return h ? h.split('=').slice(1).join('=') : d; };
  const root = path.join(__dirname, '..', '..');
  const readJson = (f) => JSON.parse(fs.readFileSync(path.resolve(f), 'utf8'));
  const R = readJson(arg('reviews', path.join(root, 'data', 'reviews.json')));
  const S = readJson(arg('shows', path.join(root, 'data', 'shows.json')));
  const hits = auditHubMismatches(Array.isArray(R) ? R : (R.reviews || Object.values(R)), Array.isArray(S) ? S : S.shows);
  for (const h of hits) console.log(`${h.showId} | hub ${h.hub} (${h.hubRegions.join('/')}) vs show ${h.showRegion} | ${h.url}`);
  console.log(`bww hub/city audit: ${hits.length} included review(s) whose hub is outside the show's region`);
  process.exit(hits.length ? 1 : 0);
}
