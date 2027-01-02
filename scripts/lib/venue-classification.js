/**
 * Venue classification for NYC + London theatres.
 *
 * West End = SOLT member theatres / Theatreland. Source: data/west-end-venues.json
 * Off-West End = everything else in London.
 * Known Off-Broadway venues: data/off-broadway-venues.json — used as a fallback
 *   when TodayTix omits the "Off Broadway" subcategory tag (it mis-tags shows;
 *   Broken Snow at Theatre 71 slipped through and needed a manual add, 2026-05-27).
 *
 * Both venue lists store ALREADY-NORMALIZED names (lowercase, trailing
 * "theatre"/"theater" + parentheticals stripped per normalizeVenueName).
 */

const { foldDiacritics } = require('./title-match');
// Single home of the placeholder predicate (S4-T7): the census CLI, this
// write-time guard and the source lint all require() this same module.
const { isPlaceholderVenue } = require('./placeholder-venue');
const { BROADWAY_THEATERS, normalizeVenueName: normalizeBroadwayVenue } = require('./broadway-theaters');
const venueList = require('../../data/west-end-venues.json');
const obVenueList = require('../../data/off-broadway-venues.json');

const WEST_END_VENUES = new Set(venueList);
const OFF_BROADWAY_VENUES = new Set(obVenueList);

function normalizeVenueName(venue) {
  if (!venue) return '';
  return venue.trim().toLowerCase()
    .replace(/[\u2018\u2019\u2032]/g, "'") // Normalize curly/prime apostrophes to straight
    .replace(/\s*\(.*\)$/, '')       // Strip parenthetical (e.g., "(National Theatre)")
    .replace(/ theatre$| theater$/, '') // Strip trailing "Theatre"/"Theater"
    .replace(/^the\s+/, ''); // Strip leading "The " so "West End Theatre" normalizes the same
    // as "The West End Theatre", and "American Irish Historical Society" the same as "The
    // American Irish Historical Society" -- Playbill's <title> venue text carries the definite
    // article, shows.json usually doesn't, and without this every such venue false-positived as
    // a mismatch in validate-show-venue.js (BRO-2544). Safe against the "leading word collapse"
    // hazard documented above venuesMatch() (deduplication.js) because this strips a fixed,
    // meaningless article -- it never truncates to a shared first CONTENT word the way the old
    // canonicalVenue() fallback did ("The Duke on 42nd Street" still normalizes to "duke on
    // 42nd street", not "duke", so it stays distinct from "The Public Theater" -> "public").
}

// BRO-9671: feeds write comma-inverted names ("Haymarket, Theatre Royal",
// "Theatre Royal, Haymarket", "Theatre Royal, Haymarket, London") that
// normalise to keys absent from the venue lists, so heal-shows flipped those
// West End rows to off-west-end. Only the inversion shape is accepted: two
// parts (after dropping a trailing ", London"), one of them a bare theatre
// head ("Theatre" / "Theatre Royal"), no parentheses. That keeps locality
// suffixes ("Lyric Theatre, Hammersmith", "Apollo, Victoria", "Palace
// Theatre, (Manchester)") from matching a listed house by concatenation.
// Kept out of normalizeVenueName itself: ~20 callers use it as a dedup key.
// Mirrored in src/lib/venue-classification.ts (parity:
// tests/unit/venue-classification-comma-parity.test.ts).
const THEATRE_HEAD_RE = /^(the\s+)?theat(re|er)(\s+royal)?$/i;
function commaVariants(venue) {
  if (typeof venue !== 'string' || /[()]/.test(venue)) return [];
  let parts = venue.split(',').map((p) => p.trim()).filter(Boolean);
  if (parts.length === 3 && /^london$/i.test(parts[2])) parts = parts.slice(0, 2);
  if (parts.length !== 2) return [];
  if (!parts.some((p) => THEATRE_HEAD_RE.test(p))) return [];
  return [`${parts[0]} ${parts[1]}`, `${parts[1]} ${parts[0]}`];
}

// Returns the raw venue form whose normalised key is in `set`, or null.
function matchVenueInSet(venue, set) {
  if (set.has(normalizeVenueName(venue))) return venue;
  for (const v of commaVariants(venue)) if (set.has(normalizeVenueName(v))) return v;
  return null;
}

function isOffWestEndVenue(venue) {
  if (!venue || venue === 'TBA') return false;
  return !isWestEndVenue(venue);
}

function isWestEndVenue(venue) {
  if (!venue || venue === 'TBA') return false;
  return matchVenueInSet(venue, WEST_END_VENUES) !== null;
}

// Off-West-End London PRODUCING houses (BRO-8120): subsidised/commissioning
// theatres whose own runs get West End critic coverage. The historical WE
// backfill (discover-historical-shows-we.js / promote-historical-we.js) used
// to take WEST_END_VENUES only, so closed Almeida/Young Vic/Barbican/Donmar
// runs were never minted and their reviews were orphaned. Name test is a
// word-boundary regex on the normalised name so "Old Vic"/"Young Vic" and
// "Barbican"/"Barbican Centre" stay distinct from West End houses.
// BRO-9879 added the houses below that readers logged most and that had no page: The Other Palace
// (Heathers, 3,950 diary ratings), Charing Cross, Turbine, Sadler's Wells and its Peacock.
const OFF_WEST_END_PRODUCING_HOUSE_RE = /^(almeida|young vic|barbican( theatre| centre)?|pit|tricycle|donmar( warehouse)?|hampstead|bush|kiln|arcola|park|orange tree|soho|menier chocolate factory|southwark playhouse( borough| elephant)?|theatre royal stratford east|lyric hammersmith|bridge|(regent'?s park )?open air( theatre,? regent'?s park)?|sam wanamaker playhouse|riverside studios|other palace( - (main|studio))?|charing cross|turbine|sadler'?s wells|peacock)$/;
function isOffWestEndProducingHouse(venue) {
  if (!venue || venue === 'TBA') return false;
  if (isWestEndVenue(venue)) return false;
  return OFF_WEST_END_PRODUCING_HOUSE_RE.test(normalizeVenueName(venue).toLowerCase().trim());
}

// Theatres OUTSIDE New York that TodayTix nonetheless lists in its NYC feed
// (location=1) — and, worse, tags "Off Broadway". They are touring houses
// playing 2-3 day road dates of shows that are not New York productions at all.
//
// This needs its own denylist rather than "absent from OFF_BROADWAY_VENUES"
// because the OB allowlist is DERIVED from category='off-broadway' rows in
// shows.json and then FEEDS isKnownOffBroadwayVenue(). One mis-categorised road
// date therefore teaches the allowlist a touring venue permanently, and every
// later engagement there is minted as an Off-Broadway production, which
// re-feeds the list. State Theatre New Jersey (New Brunswick, NJ) rode that
// loop to three bogus rows — The Music Man, Spamalot and Beetlejuice (BRO-3211).
//
// Checked BEFORE the subcategory tag, because the tag is exactly what is wrong:
// TodayTix returns subcategories ["Comedy","Off Broadway"] for Beetlejuice at
// State Theatre New Jersey (verified against the live API, 2026-09-14), so a
// venue-allowlist fix alone would not have stopped the row coming straight back.
// Substring regex, NOT an exact Set — the same choice (and for the same reason)
// as SPECIAL_ENGAGEMENT_VENUE_RE below. An exact Set.has(normalizeVenueName(v))
// was tried first and is one keystroke from useless here: normalizeVenueName
// only strips a TRAILING parenthetical, a TRAILING "theatre"/"theater" and a
// LEADING "the", so every one of these real-world shapes slipped past it --
//   "State Theater New Jersey"               (American spelling; mid-string, so not stripped)
//   "State Theatre, New Jersey"              (comma)
//   "State Theatre New Jersey - New Brunswick"  (locality suffix)
// -- and a single miss is not cosmetic: the row is admitted, written as
// category='off-broadway', and build-ob-venues.js then re-learns the venue into
// the allowlist, restarting the very loop this is here to break. \W+ separators
// absorb the punctuation variants and theat(?:er|re) absorbs the spelling.
const NON_NYC_VENUE_RE = /state\W+theat(?:er|re)\W+(?:new\W+jersey|nj\b)|george\W+st(?:reet|\.)?\W+playhouse/i;

// Structural "this venue is plainly not in New York" detection, for catching
// touring/regional houses NON_NYC_VENUE_RE does not yet name by hand.
//
// Deliberately NOT a list of city keywords: that was tried and false-positived
// on real New York houses -- "Virginia Theatre" (Broadway, in the corpus today)
// trips /virginia/, the Ohio Theatre on Wooster St trips /ohio/, and anything
// on Houston St trips /houston/. Every genuine regional row in the corpus
// instead carries an explicit ", <city>, <ST>" suffix ("Goodman Theatre,
// Chicago, IL"), a shape a New York venue name never takes. The spelled-out
// state list is the no-comma fallback ("State Theatre New Jersey") and omits
// single-word state names that double as NY venue names -- Virginia, Ohio,
// Georgia, Washington -- for the same false-positive reason.
//
// Measured when introduced (BRO-3211): 0 hits across every broadway/
// off-broadway row, 26 of 29 regional rows correctly detected.
const NON_NYC_LOCALE_SUFFIX_RE = /,\s*[^,]+,\s*(?:d\.?c\.?|[a-z]{2})\.?$/i;
const SPELLED_OUT_US_STATE_RE = /\b(?:new jersey|rhode island|new hampshire|north carolina|south carolina|west virginia|connecticut|massachusetts|pennsylvania|illinois|minnesota|wisconsin|michigan|maryland|delaware|kentucky|tennessee|nebraska|oklahoma|arkansas|missouri|colorado|arizona|nevada|oregon|kansas|iowa|utah|idaho|montana|wyoming|alabama|alaska|hawaii|louisiana|mississippi|indiana)\b/i;

/**
 * True when a venue NAME itself says it is outside New York — either a
 * ", <city>, <ST>" suffix or a spelled-out non-NY state. Broader and more
 * speculative than isNonNycVenue(): use this for validation and CI guards
 * (catch the unknown next offender), and isNonNycVenue() for ingest decisions
 * (reject the ones we have confirmed). Accepts a string or a `{ name }` object.
 */
function isNonNycLocale(venue) {
  const name = typeof venue === 'string' ? venue : venue?.name;
  if (!name) return false;
  return NON_NYC_LOCALE_SUFFIX_RE.test(name) || SPELLED_OUT_US_STATE_RE.test(name);
}

/**
 * True when a venue is a known non-New-York house. Such a venue can never be
 * Broadway or Off-Broadway no matter how TodayTix tags it. Accepts a string
 * venue name or a TodayTix-shape `{ name }` object.
 */
function isNonNycVenue(venue) {
  const name = typeof venue === 'string' ? venue : venue?.name;
  if (!name) return false;
  return NON_NYC_VENUE_RE.test(name);
}

/**
 * True when a venue name matches a theatre we already classify as
 * Off-Broadway. Lets discovery rescue OB shows that TodayTix lists without
 * the "Off Broadway" subcategory tag. Accepts a string venue name or a
 * TodayTix-shape `{ name }` object.
 */
function isKnownOffBroadwayVenue(venue) {
  const name = typeof venue === 'string' ? venue : venue?.name;
  if (!name || name === 'TBA') return false;
  return matchVenueInSet(name, OFF_BROADWAY_VENUES) !== null;
}

// Non-traditional NYC venues large/prestigious enough that content-verifier's
// off-broadway prompt (wrongProdExamples: "Broadway production") makes an LLM
// treat their mere mention as proof of a wrong production — even though several
// are already catalogued here as category='off-broadway' (Park Avenue Armory,
// Carnegie Hall, NYU Skirball, New York City Center) or type='opera'
// (Metropolitan Opera House, already carved out separately). Found live via
// Les Misérables: The Arena Concert Spectacular @ Radio City Music Hall
// (2026-07-30): two correctly-attributed reviews were flagged wrongProduction
// with reasoning "Radio City Music Hall...is a Broadway venue, not an
// Off-Broadway venue". Substring match (not exact Set) since venue strings
// carry suffixes ("Stern Auditorium / Perelman Stage at Carnegie Hall").
const SPECIAL_ENGAGEMENT_VENUE_RE = /radio city music hall|park avenue armory|carnegie hall|nyu skirball|new york city center|metropolitan opera house/i;

function isSpecialEngagementVenue(venue) {
  if (!venue || venue === 'TBA') return false;
  return SPECIAL_ENGAGEMENT_VENUE_RE.test(venue);
}

// ── Non-theatre venues (2026 data audit, BRO-4204 S4-T6) ─────────────────────
//
// Stadiums, arenas, concert halls, cabaret rooms and one-off attraction sites
// in both markets. A listing at one of these is a concert, a sports fixture, a
// fairground ride or a cabaret night — not a staged production — unless
// something else vouches for it: TodayTix tagging it Plays/Musicals (NYC path
// only), or a registered outlet reviewing it (the aggregator promoters, which
// do not consult this regex — see docs/show-inclusion-policy.md).
//
// Every named venue below is either a real row from the audit's non-theatre
// accounting (Joe's Pub, 54 Below, Carnegie Hall, Radio City Music Hall,
// Bowery Ballroom, Twickenham Stadium, Eventim Apollo, Royal Albert Hall,
// Royal Festival Hall / Queen Elizabeth Hall, Alexandra Palace, King's Place,
// Battersea Power Station) or an obvious sibling TodayTix lists in the same
// feeds. Substring regex, not a normalized Set, for the same reason as
// NON_NYC_VENUE_RE: the strings carry suffixes ("Stern Auditorium / Perelman
// Stage at Carnegie Hall", "Joe's Pub at The Public Theatre").
//
// Deliberately NOT matched (each one is a theatre that a looser token hits):
//   - bare "park": Park Theatre (20 Off-West End rows), Regent's Park Open Air
//     Theatre, Park Avenue Armory. Festival/one-night park bookings fall to
//     the one-night gate instead.
//   - bare "wembley": Troubadour Wembley Park Theatre (Starlight Express).
//   - bare "apollo": Apollo Theatre / Apollo Victoria are West End houses.
//   - "Barbican Centre" / "Barbican Theatre": only Barbican Hall (the concert
//     hall) matches.
//   - "Alexandra Palace Theatre": the restored Victorian theatre inside Ally
//     Pally stages plays and pantos; the bare site name is the concert venue.
//   - "Arena Stage" (Washington DC regional theatre) despite the arena token.
//   - "Shoreditch Town Hall" (an arts venue that stages theatre): only NYC's
//     "The Town Hall" matches.
//   - "Wilton's Music Hall" (an Off-West End theatre): Radio City Music Hall
//     and Music Hall of Williamsburg still match.
const NON_THEATRE_VENUE_RE = new RegExp([
  // NYC concert halls, arenas, stadiums
  'carnegie hall', 'radio city music hall', 'madison square garden', 'barclays center',
  'beacon theat(?:re|er)', '(?:^|\\bthe\\s+)town hall\\b',
  // NYC cabaret rooms and jazz clubs
  '\\b54 below\\b', "feinstein['’]?s", "joe['’]?s pub", '\\bbirdland\\b', 'caf[eé] carlyle',
  'bowery ballroom', 'hammerstein ballroom', 'blue note', 'village vanguard', "dizzy['’]?s club",
  'green room 42', "don['’]?t tell mama", 'comedy cellar',
  // London stadiums and arenas
  'twickenham (?:stadium|stoop)', 'wembley (?:stadium|arena)', 'ovo arena', '\\bthe o2\\b',
  '\\bo2 (?:arena|academy|shepherd)', 'alexandra palace(?!\\s+theat)', 'crystal palace',
  // London concert halls
  'royal albert hall', 'barbican hall', 'royal festival hall', 'queen elizabeth hall', 'purcell room',
  'southbank centre', 'cadogan hall', 'union chapel', 'eventim apollo', 'hammersmith apollo',
  "king['’]?s place",
  // London cabaret rooms and jazz clubs
  "ronnie scott['’]?s", 'crazy coqs', 'pizza express (?:live|jazz)', 'jazz caf[eé]',
  // London one-off attraction sites (fairground rides, park festivals)
  'battersea power station', '\\bhyde park\\b',
  // Generic tokens (both markets)
  '\\bstadium\\b', '\\barena\\b(?!\\s+stage\\b)', '\\bconcert hall\\b',
  "(?<!wilton['’]s\\s)\\bmusic hall\\b", '\\bjazz club\\b', '\\bcabaret\\b', '\\bcomedy club\\b',
  '\\bracecourse\\b',
].join('|'), 'i');

/**
 * True when a venue is a stadium, arena, concert hall, cabaret room or
 * attraction site (NON_THEATRE_VENUE_RE). Accepts a string or a TodayTix-shape
 * `{ name }` object. Not a market decision on its own: discovery's
 * isNonTheaterContent() applies the Plays/Musicals override for NYC and
 * rejects outright for London; validate-data.js pairs it with the review /
 * opera / theatre-house exemptions via isUnreviewedNonTheatreRow().
 */
function isNonTheatreVenue(venue) {
  const name = typeof venue === 'string' ? venue : venue?.name;
  if (!name || name === 'TBA') return false;
  return NON_THEATRE_VENUE_RE.test(name);
}

// Greater London receiving houses whose listings are UK tour stops, not London
// productions (audit bucket "Tour stops at receiving houses": I'm Every Woman,
// Noughts and Crosses and Jack and the Beanstalk at Hackney Empire; The Karate
// Kid, Dear England and The Choir of Man at New Wimbledon Theatre). None is a
// SOLT house, so isOffWestEndVenue() files them as off-west-end. The London
// discovery paths reject these outright; a production critics review there
// (the Hackney panto, say) still arrives through the aggregator promoters.
const LONDON_RECEIVING_HOUSE_RE = /hackney empire|new wimbledon theat(?:re|er)|richmond theat(?:re|er)|churchill theat(?:re|er)|fairfield halls|new victoria theat(?:re|er)/i;

function isLondonReceivingHouse(venue) {
  const name = typeof venue === 'string' ? venue : venue?.name;
  if (!name || name === 'TBA') return false;
  return LONDON_RECEIVING_HOUSE_RE.test(name);
}

const BROADWAY_HOUSE_NAMES = new Set();
for (const t of Object.values(BROADWAY_THEATERS)) {
  if (t.canonical) BROADWAY_HOUSE_NAMES.add(normalizeBroadwayVenue(t.canonical));
  for (const alias of t.aliases || []) BROADWAY_HOUSE_NAMES.add(normalizeBroadwayVenue(alias));
}

/**
 * True when a venue is a SOLT West End house or one of the official Broadway
 * houses — the two lists we hold that are theatres by definition. Exact match
 * on the normalized name (findTheater() did partial matching before BRO-5088, which let
 * "Broadway Comedy Club" pass as the Broadway Theatre). The Off-Broadway
 * allowlist is deliberately NOT consulted: it is derived from
 * category='off-broadway' rows and already carries Joe's Pub, 54 Below and
 * Carnegie Hall, which is the contamination this audit is cleaning up.
 */
function isTheatreHouse(venue) {
  const name = typeof venue === 'string' ? venue : venue?.name;
  if (!name || name === 'TBA') return false;
  return isWestEndVenue(name) || BROADWAY_HOUSE_NAMES.has(normalizeBroadwayVenue(name));
}

/**
 * validate-data.js decision for the S4-T8 warning (owner rule D3, 2026 audit):
 * a row at a non-theatre venue is suspect unless it has a review, is opera, or
 * sits in a theatre house. WARN, not error — the reviewed/opera rows are kept
 * on purpose and discovery now refuses new ones at ingest, so this is the
 * backstop for rows that were already in the file or came from a manual add.
 * Extracted here (CLAUDE.md §15) so the colocated test requires the real
 * decision instead of re-implementing it.
 *
 * @param {object} show        a shows.json row
 * @param {boolean} hasReviews whether reviews.json has at least one row for show.id
 */
function isUnreviewedNonTheatreRow(show, hasReviews) {
  if (!show || !show.venue) return false;
  if (hasReviews) return false;
  if (show.type === 'opera') return false;
  if (!isNonTheatreVenue(show.venue)) return false;
  return !isTheatreHouse(show.venue);
}

/**
 * Get the market pool for a category. Shows within the same pool share a
 * browse page and must be deduplicated against each other.
 * Returns 'london' for west-end/off-west-end, 'nyc' for broadway/off-broadway.
 */
function getMarketPool(category) {
  const cat = category || 'broadway';
  if (cat === 'west-end' || cat === 'off-west-end') return 'london';
  return 'nyc';
}

/**
 * Market pool for a show ENTRY (BRO-6716). getMarketPool(category) reads a UK
 * regional ('regional' category, e.g. Leeds Playhouse) as 'nyc', so a UK regional
 * and its West End transfer looked cross-market and a UK regional looked like the
 * same pool as Broadway. A UK regional house (uk-regional-venues.json) is 'london'.
 * @param {{category?: string|null, venue?: string|null}} show
 */
function getShowMarketPool(show) {
  if (show && show.category === 'regional' && require('./market-label').isUkRegionalVenue(show.venue)) return 'london';
  return getMarketPool(show && show.category);
}

/** Returns true for both 'west-end' and 'off-west-end' — i.e., any London market. */
function isLondonMarket(category) {
  return getMarketPool(category) === 'london';
}

/**
 * Show-entry `market` field for a given `category` — the actual string
 * value shows.json stores (NOT getMarketPool's 'nyc'/'london' dedup-pool
 * label, which folds 'regional' into 'nyc'). Verified against the live
 * catalog: every broadway/off-broadway show carries market:'broadway',
 * every west-end/off-west-end show carries market:'west-end', every
 * regional show carries market:'regional' (2026-08-26 census, 2790 shows).
 */
function marketForCategory(category) {
  if (category === 'regional') return 'regional';
  if (category === 'west-end' || category === 'off-west-end') return 'west-end';
  return 'broadway';
}

/**
 * Broadway category predicate for Node scripts — deliberately permissive,
 * unlike src/lib/data-core.ts's isBroadwayShow() (made strict in #1428 for
 * UI symmetry with getOffBroadwayShows()).
 *
 * CONVENTION: null/undefined category counts as Broadway. Historically this
 * mattered a lot — ~1958 pre-2024 historical-import shows had null category
 * until scripts/backfill-show-category.js stamped them (#1428 follow-up,
 * 2026-08-13); validate-data.js now hard-fails any open/previews/upcoming/
 * announced/closed show with a missing category, so in practice every live
 * show has one. This predicate stays permissive anyway as a defensive
 * convention for scripts/ (audits, backfills, historical corpus scans) where
 * treating an unexpected null category as Broadway is the safer failure mode
 * than silently excluding a real Broadway show — see #1471. Always use this
 * predicate — never reimplement `!s.category || s.category === 'broadway'`
 * inline.
 */
function isBroadwayCategory(show) {
  if (!show) return false;
  return !show.category || show.category === 'broadway';
}

/** Off-Broadway category predicate. */
function isOffBroadwayCategory(show) {
  return !!show && show.category === 'off-broadway';
}

/**
 * "This row claims a NYC-only category but sits at a venue outside New York."
 *
 * Broadway and Off-Broadway are both New York City designations, so a row
 * carrying either category at a non-NYC venue is always a mis-categorised
 * touring/regional date — and an expensive one: build-ob-venues.js derives the
 * Off-Broadway venue allowlist FROM these rows, and isKnownOffBroadwayVenue()
 * then admits future TodayTix rows at that venue, so one bad row teaches the
 * classifier a touring house and mints more. State Theatre New Jersey rode
 * that loop to three bogus rows before anyone noticed (BRO-3211).
 *
 * Extracted here rather than left inline in validate-data.js (CLAUDE.md rule
 * 15, and a ship-check finding on the BRO-3211 follow-up): the caller is a
 * validator, so the only way to test the COMBINED category+venue decision was
 * to re-implement it in the test — which is precisely how the raw-literal form
 * this replaces came to diverge in the first place. Both validate-data.js and
 * the colocated test now require THIS function, so a change to the decision
 * cannot pass the test by construction.
 *
 * Note the null-category asymmetry, which is deliberate: isBroadwayCategory()
 * treats an absent category as Broadway (see its own comment), so this fires
 * on a null-category row at a touring house too. validate-data.js separately
 * hard-fails any null category on a live status, so in practice the only row
 * this uniquely catches is one with a null category AND an invalid/missing
 * status — narrow, but the safer direction for a guard whose whole purpose is
 * catching rows a writer should never have created.
 */
function isMisCategorisedNonNycRow(show) {
  if (!show || !show.venue) return false;
  return (isBroadwayCategory(show) || isOffBroadwayCategory(show)) && (isNonNycLocale(show.venue) || isNonNycVenue(show.venue));
}

/**
 * Write-time guard for the `venue` field (S0-T3, card 3b2637c5/#994).
 *
 * ShowScore's `.show-page-v2__info-top-line` element sometimes puts its
 * neighbourhood-filter link ("Midtown E", "Soho/Tribeca") first instead of
 * the venue link (scripts/lib/show-score-status.js, scripts/discover-new-shows.js
 * fetchShowScoreStatus) — that scraped text was flowing straight into
 * `show.venue`, producing 63 off-broadway shows with a neighbourhood blob or
 * "TBA" instead of a real venue (scripts/audit-placeholder-venues.js census).
 *
 * Fails closed: any value `isPlaceholderVenue` rejects is refused here too —
 * reuses that predicate rather than re-deriving it (CLAUDE.md §15).
 *
 * @param {string|null|undefined} rawVenue
 * @returns {string|null} the trimmed venue, or null if it's a placeholder/blob
 */
function sanitizeVenueForWrite(rawVenue) {
  if (isPlaceholderVenue(rawVenue).placeholder) return null;
  // BRO-9671: canonicalise a comma-inverted known venue at write time
  // ("Haymarket, Theatre Royal" -> "Theatre Royal Haymarket").
  const trimmed = rawVenue.trim();
  return matchVenueInSet(trimmed, WEST_END_VENUES) || matchVenueInSet(trimmed, OFF_BROADWAY_VENUES) || trimmed;
}

/**
 * Returns true if a URL belongs to a UK or major theatre outlet.
 * Used to prevent wrongShow false positives on London-market shows
 * reviewed by UK outlets.
 */
// US outlets whose hostnames contain 'theatre' — excluded from the UK hostname heuristic
const US_THEATRE_HOSTNAMES = new Set([
  'theatrely.com', 'www.theatrely.com',
  'musicaltheatrereview.com', 'www.musicaltheatrereview.com',
  'thefrontrowcenter.com', 'www.thefrontrowcenter.com',
  'nystagereview.com', 'www.nystagereview.com',
  'stageandcinema.com', 'www.stageandcinema.com',
]);
// BRO-4280: further US/AU hosts the 'theatre'/'independent'/'standard' substring wrongly reads
// as UK (corpus audit: hostnames matching the heuristic that review only US shows or are US-based).
// Matched on the registrable name, with or without www. UK blogs stay on the heuristic.
const US_OUTLET_DOMAINS = new Set([
  'mdtheatreguide.com', 'dctheatrearts.org', 'dctheatrescene.com', 'bgindependentmedia.org',
  'newyorktheatreguide.com', 'nytheatreguide.com', 'nytheatre.com', 'nytheatre-wire.com',
  'nyctheatreaddict.com', 'theatrereviews.com', 'jkstheatrescene.com',
  'jkstheatrescene.blogspot.com', 'buffalotheatreguide.com', 'leagueofcincytheatres.info',
  'localtheatreny.com', 'vegastheatrescene.com', 'nwtheatre.org', 'netheatregeek.com',
  'newhavenindependent.org', 'independent.com', 'recliningstandards.com', 'recliningstandards.org',
  'themusicaltheatrereport.com', 'morristheatredc.com', 'theatreartsdaily.com',
  'theatrereviewskurahashi.wordpress.com', 'aussietheatre.com.au', 'rachelsreviewstheatre.com',
]);

// A UK web address: every .uk name (corrblimey.uk, not only .co.uk and .org.uk) and the UK's own endings.
// Read by both checks that decide whether a review on a London show is from the UK (BRO-10559: a Scottish .uk blog was
// hidden as a "US outlet"). The Broadway-side checks keep their own narrower list on purpose: widening those hides reviews.
const UK_HOST_RE = /\.(uk|scot|wales|cymru|london)$/;
const isUkHost = (host) => UK_HOST_RE.test(String(host || '').toLowerCase());

function isUkOutletUrl(url) {
  if (!url) return false;
  try {
    const hostname = new URL(url).hostname || '';
    // Exclude known US outlets before applying 'theatre' hostname heuristic
    if (US_THEATRE_HOSTNAMES.has(hostname)) return false;
    if (US_OUTLET_DOMAINS.has(hostname.replace(/^(www|amp)\./, ''))) return false;
    // Only match genuinely UK-specific outlet hostnames.
    // DO NOT include global/US outlets like variety, nytimes, timeout here —
    // they review both Broadway and West End shows.
    return isUkHost(hostname)
      || /london|theatre|whatsonstage|thestage|theguardian|telegraph|thetimes|independent|standard|inews/.test(hostname);
  } catch {
    return false;
  }
}

/**
 * Broadway URL patterns — used by ingestion guards and CI validation.
 * Matches URLs that are clearly about Broadway productions (not WE).
 */
const BROADWAY_URL_PATTERNS = [
  /\/newyork\//i,
  /\/new-york\//i,
  /newyork\.timeout\.com/i,
  /broadway-review/i,
  /broadway-theater-review/i,  // Added 2026-04-13 — caught Booth Theatre Les Liaisons Broadway transfer
  /broadway-theatre-review/i,  // UK spelling variant
  /broadway-musical-rev/i,
  /-broadway[\.\-\/]/i,
  /\/broadway\//i,
  /-on-broadway-/i,
  /opens-on-broadway/i,
];

/** US-only outlets that never review WE shows. Conservative list to avoid false positives. */
const US_ONLY_OUTLET_IDS = new Set([
  'nypost', 'nydailynews', 'chicagotribune', 'usatoday',
  'thewrap', 'cititour', 'sea-coast-online', 'press-herald',
]);

/**
 * Returns a reason string if the URL + outlet indicate a Broadway review,
 * or null if the URL appears legitimate for a WE show.
 */
function isBroadwayUrl(url, outletId) {
  if (!url) return null;
  const lowerUrl = url.toLowerCase();
  // US-only outlet
  if (outletId && US_ONLY_OUTLET_IDS.has(outletId.toLowerCase())) {
    return `US-only outlet "${outletId}" reviewing WE show`;
  }
  // Broadway URL patterns (exclude broadwayworld.com domain matches)
  for (const pat of BROADWAY_URL_PATTERNS) {
    if (pat.test(lowerUrl)) {
      if (lowerUrl.includes('broadwayworld.com') && !lowerUrl.includes('/broadway/')) continue;
      return `Broadway URL pattern: ${pat}`;
    }
  }
  return null;
}

/**
 * Generic venue tokens that match too many unrelated URLs to be useful as
 * disambiguation signals. These get stripped from venue-substring checks in
 * audit-cross-production.js AND market-routing.js's same-title branch.
 *
 * Examples of why each is "generic":
 *   - "broadway"  → matches every URL with /broadway/ in the path
 *   - "lyceum"    → London + NYC venues share the name; substring match wins
 *                   for whichever is listed first.
 *   - "apollo"    → London Apollo, Apollo Victoria, Apollo Harlem all exist.
 *
 * Stored as a Set for O(1) membership checks. Shared so both consumers update
 * together — if a new generic-overmatching venue is discovered (e.g. via a
 * cross-production audit FP), add it here once.
 */
const GENERIC_VENUE_SLUGS = new Set([
  // NYC-ish
  'broadway', 'lyceum', 'palace', 'majestic', 'imperial', 'studio-54',
  'music-box', 'belasco', 'circle-in-the-square',
  // West End generic-ish
  'apollo', 'criterion', 'duke-of-yorks', 'gielgud', 'lyric', 'phoenix',
  'piccadilly', 'savoy', 'vaudeville', 'victoria-palace',
]);

/**
 * Canonical venue slug builder — single source shared by audit-cross-production.js,
 * audit-review-url-clusters.js, and (via the matching fold in
 * cross-production-guards.js's contentMatchesFiledUnderVenue) the review-body
 * haystack those two scripts pass it against. Previously duplicated in the two
 * audit scripts, neither folding diacritics before the ASCII strip, while the
 * guard's haystack fold had to match byte-for-byte (task #783 — folding only
 * one side would desync the pairing and break today's accented-venue matches,
 * so all three call sites had to move together).
 *
 * Strips "theatre"/"theater" and folds to a lowercase hyphen-slug; returns null
 * for empty/short inputs (<5 chars) or generic words that would over-match
 * arbitrary review URLs (e.g. "Broadway Theatre" → "broadway").
 *
 * @param {string|null|undefined} venue
 * @returns {string|null}
 */
function venueSlug(venue) {
  if (!venue || typeof venue !== 'string') return null;
  const cleaned = foldDiacritics(venue)
    .toLowerCase()
    .replace(/\btheatre\b|\btheater\b/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!cleaned || cleaned.length < 5) return null;
  if (GENERIC_VENUE_SLUGS.has(cleaned)) return null;
  return cleaned;
}

module.exports = { commaVariants, isOffWestEndProducingHouse, isOffWestEndVenue, isWestEndVenue, isKnownOffBroadwayVenue, isNonNycVenue, isNonNycLocale, NON_NYC_VENUE_RE, NON_THEATRE_VENUE_RE, isNonTheatreVenue, LONDON_RECEIVING_HOUSE_RE, isLondonReceivingHouse, isTheatreHouse, isUnreviewedNonTheatreRow, isSpecialEngagementVenue, isLondonMarket, getMarketPool, getShowMarketPool, marketForCategory, isUkHost, isUkOutletUrl, isBroadwayUrl, isBroadwayCategory, isOffBroadwayCategory, isMisCategorisedNonNycRow, sanitizeVenueForWrite, BROADWAY_URL_PATTERNS, US_ONLY_OUTLET_IDS, normalizeVenueName, WEST_END_VENUES, OFF_BROADWAY_VENUES, GENERIC_VENUE_SLUGS, venueSlug };
