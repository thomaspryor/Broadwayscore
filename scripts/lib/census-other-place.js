'use strict';

/**
 * BRO-7129: does a SERP-census candidate review the same title staged in ANOTHER
 * place than this New York show?
 *
 * The naive census arm ("<title> review", no site: and no date window) is how
 * the classics pick up every staging in the English-speaking world. King Lear
 * (Off-Broadway, The Secret Theatre, opened 2026-11-05) counted 10 "known"
 * reviews, all of other productions: Royal Exchange Manchester (Guardian, jadar,
 * theatretradge), Ian McKellen at the Duke of York's, Richmond Theatre, the Lupin
 * Theater in New Orleans, Babes with Blades in Chicago (Chicago Reader, Third
 * Coast Review). The weekly opening grade then read "0 reviews live of 13 known".
 * The existing guards only saw London houses on .uk hosts and BroadwayWorld city
 * editions.
 *
 * Two signals, New York shows only (category broadway / off-broadway), never for
 * a show that declares priorRuns (its earlier run's reviews count):
 *   1. 'place-in-slug': the URL path or SERP title names a non-New-York city or
 *      house (after the show's own title words are removed, so "Chicago" the
 *      musical or "London Road" never trips it) and names neither New York nor
 *      the show's venue.
 *   2. 'regional-outlet': the outlet is registered to a non-NY US metro, is a
 *      small outlet (tier 3+), has no standing New York coverage, and the URL or
 *      title never names New York. Big regional papers (LA Times, Chicago
 *      Tribune) send critics to Broadway, so tier 1-2 stay exempt.
 *
 * Pure (CLAUDE.md section 15): the caller passes the outlet registry entry.
 * Kill switch: CENSUS_OTHER_PLACE_DISABLED=1.
 */

const NY_CATEGORIES = new Set(['broadway', 'off-broadway']);

// Named houses and companies outside New York. Always a place, wherever they sit.
// "national-theatre" / "rsc" also name companies whose shows transfer to New York
// (BRO-4190); a New York review of the transfer names New York or the venue, and
// the NY veto below keeps it.
const OTHER_HOUSES = [
  'royal-exchange', 'duke-of-yorks', 'richmond-theatre', 'lyric-hammersmith', 'royal-court', 'almeida',
  'donmar', 'young-vic', 'old-vic', 'bridge-theatre', 'hampstead-theatre', 'menier-chocolate-factory',
  'barbican', 'southwark-playhouse', 'kiln-theatre', 'orange-tree-theatre', 'shakespeares-globe',
  'sam-wanamaker', 'national-theatre', 'royal-shakespeare-company', 'theatre-royal', 'crucible-theatre',
  'leeds-playhouse', 'oxford-playhouse', 'london-coliseum', 'chichester-festival', 'chicago-shakespeare', 'chicago-shakes',
  'goodman-theatre', 'lupin-theater', 'kennedy-center', 'arena-stage', 'guthrie-theater',
  'mark-taper', 'pasadena-playhouse', 'old-globe', 'la-jolla-playhouse', 'huntington-theatre',
  'american-repertory-theater', 'alley-theatre', 'wales-millennium-centre',
];

// Cities: a city in a slug is often the subject ("madness in Detroit", "from Texas to the
// hospital") or a modifier ("London-born revival", "London hit Cable Street"), so a city only
// counts as a staging place when it IS a path segment (an edition path: /london/, /chicago/)
// or sits next to a staging word ("musical-chicago-review", "palace-theatre-london",
// "los-angeles-theater"). A segment that merely starts with a city ("chicago-duo-zaps",
// "manchester-by-the-sea-author", "london-transplant-...") is not enough. Cities that are also
// common surnames, streets or words (Austin Pendleton, Houston Street, Phoenix Theatre
// Ensemble, Bath, Oxford) are left out.
const CITIES = [
  'chicago', 'los-angeles', 'san-francisco', 'san-diego', 'boston', 'philadelphia', 'washington-dc',
  'seattle', 'atlanta', 'minneapolis', 'pittsburgh', 'new-orleans', 'nola', 'baltimore', 'nashville',
  'st-louis', 'kansas-city', 'milwaukee', 'cincinnati', 'toronto', 'chicagoland',
  'london', 'west-end', 'manchester', 'birmingham', 'liverpool', 'leeds', 'bristol', 'edinburgh',
  'glasgow', 'cardiff', 'chichester', 'sheffield', 'nottingham', 'dublin', 'belfast',
  'stratford-upon-avon',
];
const STAGING_WORDS = new Set([
  'review', 'reviews', 'theatre', 'theater', 'theatres', 'theaters', 'musical', 'production', 'staging',
  'premiere', 'playhouse', 'opera', 'coliseum', 'centre', 'stage', 'run', 'revival', 'shakes',
]);
// A house noun one word further on still names a staging place ("st-louis-family-theatre").
const HOUSE_NOUNS = new Set(['theatre', 'theater', 'playhouse', 'opera', 'centre']);
// "London hit", "London-born", "Chicago transfer": the city describes this show's history.
const CITY_MODIFIER_VETO = new Set(['hit', 'born', 'import', 'transfer', 'transfers', 'transplant', 'smash', 'favorite', 'favourite', 'sensation', 'success', 'bound']);
// "from the West End", "her West End staging", "reprises his London performance": the city is
// where the show came from, so this staging is elsewhere (New York).
const CITY_ORIGIN_VETO = new Set(['from', 'her', 'his', 'their', 'its', 'reprises', 'reprise', 'reprising', 'after']);

const NY_MARKERS = [
  'new-york', 'newyork', 'nyc', 'ny', 'manhattan', 'brooklyn', 'queens', 'bronx', 'harlem',
  'broadway', 'broadways', 'off-broadway', 'offbroadway', 'off-off-broadway', 'astoria', 'long-island-city',
];

// Registry regions that are New York, national or the other market (London outlets review
// New York transfers; that call is otherProductionUrlSignal's, not this one's).
const NOT_REGIONAL = new Set(['nyc', 'nj', 'us', 'dual', 'london', 'uk']);
// A regional outlet with this many reviews already live on New York shows covers New York
// (Arts Fuse 22, Third Coast Review 2, Theater Mirror 1) and keeps its census rows: one live
// New York review is proof it sends critics here, and dropping its rows would blind the
// recall probes (coverage-adversarial-probe, audit-serp-census-recall) to that outlet.
const NY_COVERAGE_MIN = 1;

function tokensOf(s) {
  return String(s || '').toLowerCase()
    .replace(/[\u2019']/g, '')
    .split(/[^a-z0-9]+/).filter(Boolean);
}

/** Start indexes of every contiguous occurrence of phrase ("a-b") in tokens. */
function runsAt(tokens, phrase) {
  const want = phrase.split('-');
  const at = [];
  for (let i = 0; i + want.length <= tokens.length; i++) {
    let ok = true;
    for (let k = 0; k < want.length; k++) if (tokens[i + k] !== want[k]) { ok = false; break; }
    if (ok) at.push(i);
  }
  return at;
}
const hasRun = (tokens, phrase) => runsAt(tokens, phrase).length > 0;

function cityStaged(tokens, city) {
  const len = city.split('-').length;
  return runsAt(tokens, city).some((i) => {
    const before = tokens[i - 1];
    const after = tokens[i + len];
    // "London hit", "Edinburgh Fringe hit", "London-born": the show's history, not this staging.
    if (CITY_MODIFIER_VETO.has(after) || CITY_MODIFIER_VETO.has(tokens[i + len + 1])) return false;
    if (CITY_ORIGIN_VETO.has(before) || (before === 'the' && CITY_ORIGIN_VETO.has(tokens[i - 2]))) return false;
    // "London Review of Books" is a magazine, not a London review.
    if (after === 'review' && tokens[i + len + 1] === 'of') return false;
    return STAGING_WORDS.has(before) || STAGING_WORDS.has(after) || HOUSE_NOUNS.has(tokens[i + len + 1]);
  });
}

function pathOf(u) {
  try { return decodeURIComponent(new URL(u).pathname); } catch { return null; }
}

/**
 * @param {string} url candidate URL
 * @param {string|null} serpTitle SERP result title (empty for prior-census reseeds)
 * @param {{category?: string, title?: string, venue?: string, priorRuns?: any[]}} show
 * @param {{region?: string, tier?: number, isDualMarket?: boolean, standingMarkets?: string[], standingCoverage?: any, displayName?: string, nyReviewCount?: number}|null|(() => object|null)} outletArg
 *   registry entry for the URL's host plus nyReviewCount (its live reviews on New York shows),
 *   or a function returning it (called only for an in-scope show, so London shows never pay
 *   for the lookup)
 * @returns {{signal: string, detail: string}|null}
 */
function censusOtherPlaceSignal(url, serpTitle, show, outletArg) {
  if (process.env.CENSUS_OTHER_PLACE_DISABLED === '1') return null;
  if (!show || !NY_CATEGORIES.has(show.category)) return null;
  if (Array.isArray(show.priorRuns) && show.priorRuns.length > 0) return null;
  const path = pathOf(url);
  if (path == null) return null;
  const outlet = typeof outletArg === 'function' ? outletArg() : outletArg;

  // The show's own title words never count ("Chicago" the musical, "London Road").
  const titleSet = new Set(tokensOf(show.title));
  const strip = (s) => tokensOf(s).filter((t) => !titleSet.has(t));
  const outletToks = new Set(outlet && outlet.displayName ? tokensOf(outlet.displayName) : []);
  const titleToks = strip(serpTitle).filter((t) => !outletToks.has(t));
  const segments = path.split('/').filter(Boolean).map(strip);
  const all = [...segments.flat(), ...titleToks];

  // The New York / venue veto reads the UNSTRIPPED words: a show titled "New York, New York"
  // or named for its venue must still be vetoed by them.
  const raw = [...path.split('/').flatMap(tokensOf), ...tokensOf(serpTitle)];
  const venueKey = tokensOf(String(show.venue || '').replace(/^the\s+/i, '')).join('-');
  if ((venueKey.replace(/-/g, '').length >= 6 && hasRun(raw, venueKey)) || NY_MARKERS.some((m) => hasRun(raw, m))) return null;

  const house = OTHER_HOUSES.find((h) => hasRun(all, h));
  if (house) return { signal: 'place-in-slug', detail: `url/title names "${house.replace(/-/g, ' ')}", not New York or ${show.venue || 'the venue'}` };
  const pathToks = segments.flat();
  const city = CITIES.find((c) => segments.some((seg) => seg.join('-') === c)
    || cityStaged(pathToks, c) || cityStaged(titleToks, c));
  if (city) return { signal: 'place-in-slug', detail: `url/title places it in ${city.replace(/-/g, ' ')}, not New York` };

  if (outlet && outlet.region && !NOT_REGIONAL.has(outlet.region)
    && Number(outlet.tier) >= 3 && !outlet.isDualMarket && !outlet.standingCoverage
    && !(Array.isArray(outlet.standingMarkets) && outlet.standingMarkets.length > 0)
    && !(Number(outlet.nyReviewCount) >= NY_COVERAGE_MIN)) {
    return { signal: 'regional-outlet', detail: `${outlet.displayName || 'outlet'} is a ${outlet.region} outlet with no New York reviews on the site` };
  }
  return null;
}

// BRO-7621: New York houses whose own productions transfer to Broadway or other
// Off-Broadway houses. A review slug reading "<title> at <one of these>" is that
// earlier staging's review (Downstate: exeuntnyc "review-downstate-at-playwrights-horizons",
// 2022), not an owed review of a production elsewhere.
// Each group is one house or company (its spellings and its own stages), so a show
// playing at any of them is never told its own house is "another" one. Spelled with
// "theater"; slugs and venues are folded to it.
const NY_HOUSE_GROUPS = [
  ['playwrights-horizons'], ['public-theater', 'the-public', 'joes-pub', 'delacorte', 'shakespeare-in-the-park'],
  ['second-stage', 'hayes', 'helen-hayes', 'tony-kiser', 'mcginn-cazale'],
  ['atlantic-theater', 'atlantic', 'linda-gross'], ['signature-theater', 'signature', 'pershing-square-signature'],
  ['new-york-theater-workshop', 'nytw'], ['vineyard-theater'], ['mcc-theater', 'mcc', 'robert-w-wilson'],
  ['lincoln-center', 'lct', 'mitzi-newhouse', 'mitzi-e-newhouse', 'claire-tow', 'vivian-beaumont', 'beaumont',
    'rose-theater', 'gerald-w-lynch'], // Lincoln Center Festival and Jazz at Lincoln Center stages (BRO-9989)
  ['the-shed'], ['park-avenue-armory'], ['st-anns-warehouse'], ['lucille-lortel'], ['minetta-lane'],
  ['soho-rep'], ['primary-stages', '59e59', 'cherry-lane'], ['rattlestick'], ['ars-nova'],
  ['classic-stage-company', 'csc', 'lynn-f-angelson'], ['irish-repertory', 'irish-rep'], ['new-world-stages'],
  ['bam', 'brooklyn-academy-of-music', 'harvey-theater', 'gilman-opera-house'], ['city-center', 'encores'], ['the-flea'],
];
const NY_OTHER_HOUSES = NY_HOUSE_GROUPS.flat();

// A company that staged its season in someone else's theater until it opened its own.
// MCC played the Lucille Lortel until its own building opened in January 2019, so
// "Charm at MCC Theater" (2017) is the Lortel run's own review (BRO-10098). The two stay
// separate groups because later Lortel shows are not MCC's.
const FORMER_HOMES = [{ company: 'mcc-theater', venue: 'lucille-lortel', before: '2019-01-01' }];
const playedAsResident = (group, venueToks, show) => FORMER_HOMES.some((f) => group.includes(f.company)
  && hasRun(venueToks, f.venue) && Boolean(show.openingDate) && String(show.openingDate) < f.before);

/** The /YYYY/MM/DD/ in a URL path, when it falls from opening to closing night. */
function datedInOwnRun(path, show) {
  const m = String(path).match(/\/(20\d\d)\/(\d\d)\/(\d\d)\//);
  const day = m && `${m[1]}-${m[2]}-${m[3]}`;
  return Boolean(day && show.openingDate && show.closingDate && day > show.openingDate && day <= show.closingDate);
}

/**
 * BRO-7621: the URL slug reads "<title> at <another New York house>", so it reviews
 * an earlier New York staging (pure). New York shows only. Vetoed when the URL also
 * names this show's own venue or Broadway, when the show plays at that house, or
 * when the show declares priorRuns (their reviews count, as for censusOtherPlaceSignal).
 * @param {string} url
 * @param {{category?: string, title?: string, venue?: string, priorRuns?: any[]}} show
 * @returns {string|null} the house named, or null
 */
function urlNamesOtherNyHouse(url, show) {
  if (process.env.CENSUS_OTHER_PLACE_DISABLED === '1') return null;
  if (!show || !NY_CATEGORIES.has(show.category)) return null;
  if (Array.isArray(show.priorRuns) && show.priorRuns.length > 0) return null;
  // No venue on file: nothing to tell this show's own house from another one.
  if (!String(show.venue || '').trim()) return null;
  const path = pathOf(url);
  if (path == null) return null;
  // BRO-10436: a URL dated inside this show's own run is no earlier staging (it moved house mid-run:
  // Red Bull's Government Inspector went from The Duke to New World Stages in summer 2017).
  if (datedInOwnRun(path, show)) return null;
  const fold = (t) => (t === 'theatre' ? 'theater' : t);
  const titleKey = tokensOf(show.title).map(fold).join('-');
  if (!titleKey) return null;
  const toks = path.split('/').flatMap(tokensOf).map(fold);
  const venueToks = tokensOf(String(show.venue).replace(/^the\s+/i, '')).map(fold);
  if (hasRun(toks, venueToks.join('-'))) return null;
  if (['broadway', 'broadways'].some((m) => toks.includes(m))) return null;
  // Only the LAST "at" phrase places the staging: "began at Playwrights Horizons,
  // lands at the Golden" reviews the Golden run.
  const lastAt = toks.lastIndexOf('at');
  if (lastAt < 0 || !hasRun(toks.slice(0, lastAt), titleKey)) return null;
  const after = toks.slice(lastAt + 1);
  for (const group of NY_HOUSE_GROUPS) {
    // The show plays at this house or company's own stage (any of its names).
    if (group.some((h) => hasRun(venueToks, h.replace(/^the-/, '')))) continue;
    if (playedAsResident(group, venueToks, show)) continue;
    for (const house of group) {
      const want = house.split('-');
      const at = after[0] === 'the' && want[0] !== 'the' ? 1 : 0;
      if (want.every((w, k) => after[at + k] === w)) return house;
    }
  }
  return null;
}

/**
 * BRO-6896: apply production evidence at the census writer, including stored
 * publication dates. Opaque URLs (the WSJ's prior-season Boheme review) cannot
 * supply a date themselves. Included reviews and the target show's held files
 * can. Every dated witness must agree; missing or conflicting dates keep the
 * candidate. A review already live on this show always stays admitted.
 *
 * Pure apart from the injected, lazily called file loader. Cache only metadata,
 * once per show, rather than retaining private review text.
 */
function createCensusProductionGuard({ reviews, normalizeUrl, loadShowFiles = () => [] }) {
  const { otherProductionSignal } = require('./other-production-signal');
  const liveByShow = new Map();
  const datesByUrl = new Map();
  const heldByShow = new Map();
  const urlsOf = r => [r.url, ...(Array.isArray(r.alternateUrls) ? r.alternateUrls : [])].filter(Boolean);
  const addDate = (map, url, r) => {
    const key = normalizeUrl(url);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push({ url, publishDate: r.publishDate });
  };
  for (const r of reviews || []) {
    if (!r || !r.showId) continue;
    if (!liveByShow.has(r.showId)) liveByShow.set(r.showId, new Set());
    for (const url of urlsOf(r)) {
      liveByShow.get(r.showId).add(normalizeUrl(url));
      addDate(datesByUrl, url, r);
    }
  }
  return (url, serpTitle, show, outletArg) => {
    if (!show) return null;
    const key = normalizeUrl(url);
    if (liveByShow.get(show.id)?.has(key)) return null;
    const place = censusOtherPlaceSignal(url, serpTitle, show, outletArg);
    if (place) return place;
    // A declared inherited run may list opening night while its reviews date
    // from previews. Match the place guard's conservative transfer exemption;
    // only explicitly non-inherited prior runs can support a dated refusal.
    if (Array.isArray(show.priorRuns) && show.priorRuns.some(r => r?.inheritReviews !== false)) return null;
    if (!heldByShow.has(show.id)) {
      const dates = new Map();
      try {
        for (const r of loadShowFiles(show.id) || []) {
          if (!r) continue;
          // A human's early-date allowance on this show is not overruled.
          const witness = r.allowEarlyDate || r.humanReviewedEarlyPublish || r.allowCrossMarket
            || r.wrongProductionManualClear || r.wrongProductionOverride
            || r.humanReviewedWrongProduction === false ? { ...r, publishDate: null } : r;
          for (const u of urlsOf(r)) addDate(dates, u, witness);
        }
      } catch { /* unreadable files provide no date evidence */ }
      heldByShow.set(show.id, dates);
    }
    const witnesses = [...(datesByUrl.get(key) || []), ...(heldByShow.get(show.id).get(key) || [])];
    if (!witnesses.length) return null;
    const signals = witnesses.map(r => otherProductionSignal(r, show, { only: ['date-before-production'] }));
    return signals.every(Boolean) ? signals[0] : null;
  };
}

// BRO-8440: the same place reading for a review FILE's url, for either home market.
// London's own houses (and the generic "theatre-royal") are this market's venues, so a
// London show only counts houses and cities outside London. Bath and Oxford stay out for
// the reason CITIES gives (common words, surnames); Bath is also the usual pre-transfer
// tryout house, so its reviews are the same staging.
const LONDON_AREA_HOUSES = new Set([
  'duke-of-yorks', 'richmond-theatre', 'lyric-hammersmith', 'royal-court', 'almeida', 'donmar', 'young-vic',
  'old-vic', 'bridge-theatre', 'hampstead-theatre', 'menier-chocolate-factory', 'barbican', 'southwark-playhouse',
  'kiln-theatre', 'orange-tree-theatre', 'shakespeares-globe', 'sam-wanamaker', 'national-theatre', 'theatre-royal',
  'london-coliseum',
]);
const UK_REGIONAL_HOUSES = [
  'lowry', 'birmingham-rep', 'sheffield-theatres', 'liverpool-everyman', 'royal-lyceum', 'citizens-theatre',
  'theatr-clwyd', 'nottingham-playhouse', 'northern-stage', 'hull-truck', 'curve-leicester', 'mayflower-theatre',
  // BRO-4919: Guildford Shakespeare Co's outdoor double bill at Braboeuf Manor (2026) landed on the
  // Shakespeare's Globe Much Ado and Love's Labour's Lost pages; the url named the house and nothing read it.
  'braboeuf-manor',
  // "lowry", not "the-lowry": a title's "the" is stripped before matching (Jack and The Beanstalk).
];
const UK_REGIONAL_CITIES = [
  'norwich', 'newcastle', 'newcastle-upon-tyne', 'salford', 'plymouth', 'southampton', 'leicester', 'coventry',
  'aberdeen', 'dundee', 'swansea', 'bradford', 'blackpool', 'bournemouth', 'canterbury', 'cheltenham', 'ipswich',
  'northampton', 'derby', 'sunderland', 'inverness', 'stoke-on-trent', 'milton-keynes', 'wolverhampton', 'exeter',
  'truro', 'harrogate', 'scarborough', 'darlington', 'brighton', 'guildford',
];
const LONDON_MARKERS = ['london', 'west-end', 'westend'];
// A touring staging: only as the slug's last words ("operation-mincemeat-touring").
const TOUR_TAILS = ['touring', 'uk-tour', 'national-tour'];

function urlPlaceLists(market) {
  if (market === 'london') {
    return {
      houses: [...OTHER_HOUSES.filter((h) => !LONDON_AREA_HOUSES.has(h)), ...UK_REGIONAL_HOUSES],
      cities: [...CITIES.filter((c) => !LONDON_MARKERS.includes(c)), ...UK_REGIONAL_CITIES],
      home: LONDON_MARKERS,
    };
  }
  if (market === 'nyc') return { houses: [...OTHER_HOUSES, ...UK_REGIONAL_HOUSES], cities: [...CITIES, ...UK_REGIONAL_CITIES], home: NY_MARKERS };
  return null;
}

/**
 * The place a review url's path stages the show in, when that place is outside the
 * show's home market and is not its venue; else null. Reads only the path, with the
 * census matcher's rules: a city counts as a whole path segment, next to a staging
 * word (cityStaged), or as the last words of a "review-..." slug
 * ("review-blue-man-holiday-chicago"); a house counts anywhere. The show's own title
 * words never count, and a path naming the home market or the venue counts for nothing.
 * @param {string} url
 * @param {{title?: string, venue?: string|{name?: string}}} show
 * @param {'nyc'|'london'} market
 * @returns {string|null} the place, hyphenated ("newcastle", "birmingham-rep")
 */
function urlStagedElsewhere(url, show, market) {
  const lists = urlPlaceLists(market);
  const path = pathOf(url);
  if (!lists || path == null || !show) return null;
  const titleSet = new Set(tokensOf(show.title));
  // A file extension is not a slug word ("...-touring.html").
  const rawSegments = path.split('/').filter(Boolean).map((s) => tokensOf(s.replace(/\.(?:s?html?|php|aspx?)$/i, '')));
  const segments = rawSegments.map((seg) => seg.filter((t) => !titleSet.has(t)));
  const raw = rawSegments.flat();
  const venueName = typeof show.venue === 'object' && show.venue ? show.venue.name : show.venue;
  const venueFull = tokensOf(String(venueName || '').replace(/^the\s+/i, '')).join('-');
  const venueStem = tokensOf(String(venueName || '').replace(/^the\s+/i, '').replace(/\s+theat(?:re|er)$/i, '')).join('-');
  // Full name ("polka-theatre") or its distinctive stem ("lyric-hammersmith"); a short stem
  // ("polka", "bush") only counts with its house noun, which the full name covers.
  const namesVenue = (venueFull.replace(/-/g, '').length >= 6 && hasRun(raw, venueFull))
    || (venueStem.replace(/-/g, '').length >= 6 && hasRun(raw, venueStem));
  // Home-market words read the title-stripped slug: "London Road" must not veto its own regional review.
  if (namesVenue || lists.home.some((m) => segments.some((seg) => hasRun(seg, m)))) return null;

  const all = segments.flat();
  const house = lists.houses.find((h) => hasRun(all, h));
  if (house) return house;
  const endsWith = (seg, phrase) => { const n = phrase.split('-').length; return seg.length > n && seg.slice(-n).join('-') === phrase; };
  const city = lists.cities.find((c) => segments.some((seg) => seg.join('-') === c
    || (seg[0] === 'review' && endsWith(seg, c))) || cityStaged(all, c));
  if (city) return city;
  // Tour tails read the unstripped segment: the title words are what precede them.
  return TOUR_TAILS.find((t) => rawSegments.some((seg) => endsWith(seg, t))) || null;
}

module.exports = { TOUR_TAILS, urlStagedElsewhere, censusOtherPlaceSignal, createCensusProductionGuard, urlNamesOtherNyHouse, NY_HOUSE_GROUPS, NY_OTHER_HOUSES, OTHER_HOUSES, CITIES, NY_MARKERS, NY_COVERAGE_MIN };
