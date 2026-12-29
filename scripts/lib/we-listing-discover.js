/**
 * West End / Off-West-End "shows we don't have at all" discovery (task
 * #1466, the WE analogue of the OB aggregator-roundup backstop in
 * promote-ob-venue-candidates.js).
 *
 * The existing WET/TR/LBO discover libs (wet-roundup-discover.js,
 * tr-roundup-discover.js, lbo-roundup-discover.js) all take a KNOWN show
 * object and search for ITS roundup — they can only confirm outlet coverage
 * for a show already in shows.json (see gap-reference-sources.js). None of
 * them can answer "what NEW show does this roundup page name?" This module
 * is the reverse direction: crawl each source's own LISTING of recent
 * roundups (not a per-show search) and extract {title, venue} candidates.
 *
 * Verified live sources (2026-08-14):
 *   - WestEndTheatre.com: WP-API category=10 (Reviews) WITHOUT a `search=`
 *     param returns the 20 most recent roundup posts across ALL shows.
 *     Post titles follow "<Show Title> Review(s): <subhead>" consistently.
 *     Venue is NOT in the listing — a per-post fetch is needed, and each
 *     post's NewsArticle JSON-LD `description` reliably reads "...of <Show
 *     Title> at <Venue>, ...", which also carries datePublished. This
 *     category spans ALL UK theatre WET covers (confirmed live: RSC
 *     Stratford and National Theatre pages appear here too), so a venue
 *     check is NOT optional — see decideWestEndAggregatorPromotion.
 *   - theatre.reviews: per its own discover lib, has "no listing-page
 *     equivalent of BWW's /reviews.php" — excluded here, not just unused.
 *   - London Box Office: news-sitemap.xml lists every /news/post/ URL with
 *     <lastmod>, no per-article fetch needed. Review-roundup slugs embed
 *     BOTH title and venue ("review-roundup-<title>-<venue>",
 *     "<title>-<venue>-review", etc.) — matchWestEndVenueFromSlug() below
 *     extracts both by finding which canonical West End venue name is a
 *     substring of the slug (same "bounded construction, validated per
 *     candidate" pattern lbo-roundup-discover.js already uses).
 *
 * Deliberately WEST END ONLY, not Off-West-End: unlike Off-Broadway (which
 * has a curated OFF_BROADWAY_VENUES directory), there is no curated
 * Off-West-End venue directory — isOffWestEndVenue() just means "not a known
 * West End venue," which is true of RSC Stratford, regional UK receiving
 * houses, and literally everything else in the world. Gating on
 * WEST_END_VENUES (55 curated theatres) is the only directory precise
 * enough to auto-promote unattended; a genuine new Off-West-End venue still
 * needs a human (same reasoning OB's decideOffBroadwayAggregatorPromotion
 * used for --admin-force on uncatalogued venues).
 */

const { WEST_END_VENUES } = require('./venue-classification');
const { foldDiacritics } = require('./title-match');
const { fixMisCasedRomanNumerals } = require('./title-display-case');
// Shared JSON-LD reader — handles schema.org @graph, which a hand-rolled
// `Array.isArray(x) ? x : [x]` silently misses (scripts/lib/jsonld.js).
const { parseJsonLd, hasJsonLdType } = require('./jsonld');

// Slugs kept AS-IS (not "the "-stripped): WEST_END_VENUES already carries
// both "old vic" and "the old vic" as separate entries specifically so a
// slug like "...-the-old-vic-review" can match the longer, more specific
// "the-old-vic" form first (sorted longest-first below) rather than leaving
// a stray "-the-" fragment in the extracted title remainder.
//
// Minimum length 5 (not 4): live-tested 2026-08-14 and found "arts" (4
// chars, a real WEST_END_VENUES entry) false-matching inside unrelated slugs
// — "review-heathers-the-musical-arts-at-marble-arch" (the actual venue is
// "@sohoplace", not "Arts") — because "arts" is also an ordinary English
// word, unlike every other venue name in the list. A genuine Arts Theatre
// roundup simply won't auto-match via this slug matcher; it still reaches
// promotion via the WET-listing path (which validates venue from prose, not
// a slug substring) or a human add.
const WE_SLUG_MIN_LENGTH = 5;
// Canonical venue names excluded from slug matching entirely even though
// they're long enough to pass WE_SLUG_MIN_LENGTH — adversarial ship-check
// review (2026-08-14) found both are common enough as OTHER real, non-West-
// End venues' names that a slug substring match would misattribute them:
// "playhouse" (Nottingham Playhouse, Liverpool Playhouse, Leeds Playhouse —
// all real regional receiving houses) and "cambridge" (Cambridge Arts
// Theatre, a real regional venue unrelated to the West End's Cambridge
// Theatre). Same treatment as "arts" above — excluded from the SLUG matcher
// only; a genuine West End Playhouse/Cambridge Theatre roundup still reaches
// promotion via the WET-listing path, which validates venue from prose via
// venueFromWetDescription, not a slug substring.
//
// "lyric" joined the exclusion list after BRO-3716: the bare word matches
// WEST_END_VENUES' "Lyric" (Shaftesbury Avenue) but also matches inside
// "an-ideal-husband-lyric-hammersmith-review2" — Lyric Hammersmith is a
// real, distinct, NON-West-End venue. The false match minted a second,
// garbage-titled show ("An Ideal Husband Hammersmith Review2") duplicating
// the correctly-entered an-ideal-husband-west-end-2026.
//
// BRO-3787: systematic audit of every remaining short (<=8 char slug)
// WEST_END_VENUES entry for the same collision class. Two more real,
// currently-operating NON-West-End venues share a bare name closely enough
// (and with a low enough cost of blanket exclusion — see evidence below)
// to join the Set outright, same treatment as playhouse/cambridge/lyric:
//   - "coliseum": Oldham Coliseum Theatre, a long-running Greater
//     Manchester repertory theatre — distinct from the West End's London
//     Coliseum. Cost of exclusion is near-zero: every genuine West End
//     Coliseum slug observed in this repo's audit data (giselle-london-
//     coliseum-review, kinky-boots-london-coliseum-review, now-you-see-me-
//     live-london-coliseum-review) already says "london coliseum," which
//     has its own longer, separate WEST_END_VENUES entry unaffected by
//     this exclusion — bare "coliseum" was never carrying real signal.
//   - "queen's" (slug "queens"): Queen's Theatre, Hornchurch — a real,
//     currently-operating regional producing theatre in East London/South
//     Essex. Cost of exclusion is zero going forward: the West End's own
//     "Queen's" was renamed Sondheim Theatre in 2019, so any NEW LBO/WET
//     slug for that building uses "sondheim," not "queens" — Hornchurch is
//     now the only real-world referent a "queens" slug can mean.
// The other 6 short entries flagged by this audit (apollo, garrick,
// lyceum, old vic, phoenix, savoy) are each ALSO major, currently-active
// West End venues with real, already-observed bare-slug matches in this
// repo's audit data (e.g. apollo-theatre-review, garrick-theatre-review,
// old-vic with no "the-" prefix) — ship-check adversarial review (BRO-3787)
// caught that blanket-excluding them the same way would silently break
// live discovery for the genuine West End venue, not just the false
// positive. Those 6 get the narrower, palace/national-style treatment
// below (WE_SLUG_FALSE_POSITIVE_RE) instead: reject only the specific
// colliding compound, leave the bare West End match intact.
// Checked and found to have NO practical non-West-End collision in this UK-source audit
// (left matchable, no exclusion needed): aldwych, dominion,
// dorfman, fortune, gielgud, olivier, sondheim, wyndhams/
// wyndham's. "fortune" was missed by the first pass of this audit (only 22
// of the 23 remaining short entries were checked) — the only non-West-End
// "Fortune Theatre" is in Dunedin, New Zealand, which closed in 2018 and is
// not a source this matcher ever sees slugs from (LBO/WET are UK-only), so
// it carries no real collision risk.
const WE_SLUG_GENERIC_EXCLUDE = new Set(['playhouse', 'cambridge', 'lyric', 'coliseum', 'queens']);
const VENUE_SLUG_ENTRIES = [...WEST_END_VENUES]
  .map(v => ({ venue: v, slug: v.replace(/[.']/g, '').replace(/\s+/g, '-') }))
  // "judi-dench-i-remember-it-well" is about the actress; only the full theater name is the venue.
  .map(e => (e.slug === 'judi-dench' ? { ...e, slug: 'judi-dench-theatre' } : e))
  .filter(e => e.slug.length >= WE_SLUG_MIN_LENGTH && !WE_SLUG_GENERIC_EXCLUDE.has(e.slug))
  .sort((a, b) => b.slug.length - a.slug.length);

/** Generic tokens that trail/lead a venue mention in a slug but aren't part
 *  of any canonical venue string here (WEST_END_VENUES entries are bare
 *  names, e.g. "soho place", not "soho place theatre"). Stripped from the
 *  title remainder after venue extraction so they don't leak into the title.
 *
 *  BRO-4204 S4-T9: also strips the roundup-article tokens LBO's CMS puts on
 *  EITHER side of the venue ("review-roundup-<title>-<venue>",
 *  "<title>-<venue>-review2", "<title>-review-round-up-<venue>",
 *  "<title>-review-<venue>") and the venue-noise words that survive venue
 *  removal ("<title>-at-the-<venue>", "<title>-<venue>-london"). Until this
 *  lived HERE, only fetchLboRecentRoundups pre-stripped a leading "review-"
 *  and a trailing "-review\d*", so the matcher itself resolved
 *  "dracula-noel-coward-review2" to "Dracula Review2" and a mid-slug
 *  "nine-night-review-trafalgar" to "Nine Night Review" (both live in
 *  data/audit/we-promotion-log.jsonl). A garbage title never dedups against
 *  the real row, mints a duplicate, and validate-data then refuses the WHOLE
 *  batch. Runs to a fixed point because the tokens nest ("...-at-the-<venue>-
 *  review" only exposes "-at-the" once "-review" is gone).
 *
 *  Trailing-only for london/west-end/at/the: a title can START with them
 *  ("London Road", "The Story", "At Home") but, once the venue is removed,
 *  never ends with them as a slug fragment. */
const ROUNDUP_PREFIX_RE = /^(?:reviews?-)?round-?ups?-|^reviews?-/;
const ROUNDUP_SUFFIX_RE = /-reviews?(?:-round-?ups?)?\d*$|-round-?ups?$/;
const LEADING_VENUE_NOISE_RE = /^(?:theatre|theater)-/;
const TRAILING_VENUE_NOISE_RE = /-(?:theatre|theater|london|west-end|at|the)$/;
const MAX_STRIP_PASSES = 6;
function stripGenericVenueWords(remainder) {
  let out = String(remainder || '');
  for (let i = 0; i < MAX_STRIP_PASSES; i++) {
    const next = out
      .replace(ROUNDUP_PREFIX_RE, '')
      .replace(ROUNDUP_SUFFIX_RE, '')
      .replace(LEADING_VENUE_NOISE_RE, '')
      .replace(TRAILING_VENUE_NOISE_RE, '')
      .replace(/-{2,}/g, '-')
      .replace(/^-+|-+$/g, '');
    if (next === out) break;
    out = next;
  }
  return out;
}

// National Theatre South Bank names its three auditoria inside LBO's slug
// alongside "national-theatre", in either order — "the-story-OLIVIER-
// national-theatre-review" and "pride-national-theatre-DORFMAN-review" are
// both real, live-observed slugs (BRO-3716). Neither auditorium word is part
// of the show's title; left in the remainder, they produced "The Story
// Olivier" and "Pride Theatre Dorfman" — garbage titles that minted a
// second, duplicate show entry alongside the already-correct
// the-story-west-end-2026 / pride-west-end-2026. Scoped to venue === 'national'
// only, so an unrelated title that happens to contain one of these words
// elsewhere is never touched.
// "theatre"/"theater" is included here too — stripGenericVenueWords only
// catches it at the very start/end of the remainder, but removing an
// auditorium token from the middle of "pride-theatre-dorfman" leaves
// "theatre" stranded ("pride-theatre") rather than at an edge.
const NATIONAL_AUDITORIUM_TOKENS = new Set(['olivier', 'lyttelton', 'dorfman', 'theatre', 'theater']);
function stripNationalAuditorium(remainder) {
  return remainder
    .split('-')
    .filter((token) => !NATIONAL_AUDITORIUM_TOKENS.has(token))
    .join('-');
}

// Known non-West-End venues whose NAME happens to end in a canonical West
// End venue's slug, so a naive substring/suffix match misattributes them —
// live-tested 2026-08-14, both caught this way: "review-space-dogs-the
// -other-palace" (actual venue "The Other Palace") and "a-christmas-carol-a
// -ghost-story-alexandra-palace-review" (actual venue "Alexandra Palace"),
// neither West End, both matching "palace" (Palace Theatre, a real
// WEST_END_VENUES entry) as a suffix. Checked BEFORE the generic matcher so
// a known collision never silently mis-promotes; not exhaustive — a fresh
// collision found later gets added here, same as GENERIC_VENUE_SLUGS in
// venue-classification.js handles the analogous cross-production risk.
// "national" is kept matchable (unlike "playhouse"/"cambridge" above) because
// National Theatre South Bank is a real, already-catalogued WEST_END_VENUES
// entry (e.g. "The Misanthrope" @ "National Theatre (Lyttelton)" is a live
// west-end show) — but other companies also use "National" in their name and
// are NOT South Bank / West End: National Theatre Wales, National Theatre of
// Scotland, Welsh National Opera. Adversarial ship-check review (2026-08-14).
//
// BRO-3787: same "bare venue name stays matchable, only the specific
// colliding compound is rejected" treatment for 6 more short WEST_END_VENUES
// entries, each a major currently-active West End venue with real,
// already-observed bare-slug matches in this repo's audit data — so, unlike
// coliseum/queens above, blanket Set-exclusion would have cost real signal:
//   - apollo: O2 Apollo Manchester ("o2-apollo"/"apollo-manchester").
//   - garrick: Lichfield Garrick Theatre ("lichfield-garrick") — the exact
//     "real-venue's-name-as-a-compound-word" pattern lyric/Lyric Hammersmith
//     hit in BRO-3716.
//   - lyceum: Royal Lyceum Theatre, Edinburgh ("royal-lyceum"/
//     "lyceum-edinburgh").
//   - old vic: Bristol Old Vic ("bristol-old-vic"). Genuine West End Old Vic
//     slugs observed in this repo's audit data (arcadia-old-vic-review,
//     review-a-christmas-carol-old-vic) use bare "old-vic" with no "the-"
//     prefix, so excluding "old-vic" from VENUE_SLUG_ENTRIES entirely (as
//     first attempted) would have broken real discovery — this scoped
//     rejection preserves it.
//   - phoenix: Exeter Phoenix ("exeter-phoenix").
//   - savoy: Savoy Theatre, Monmouth ("savoy-theatre-monmouth"/
//     "monmouth-savoy").
// Additional BRO-3787 collisions: real regional UK venues that share a West
// End name (from reference knowledge; the sites below were not re-fetched):
//   - New Adelphi Theatre, Salford: salford.ac.uk/our-facilities/new-adelphi-facilities
//   - Duchess Theatre, Long Eaton: duchess-theatre.com
//   - Novello Theatre/Picture House, Sunninghill: savenph.org
//   - Hammersmith/Eventim Apollo: eventimapollo.com/venue-info/venue-history/
//   - Stockport/Altrincham Garrick: stockportgarrick.co.uk, altrinchamgarrick.co.uk
//   - Sheffield Lyceum: sheffieldtheatres.co.uk
//   - Phoenix Theatre, Blyth: thephoenixtheatre.org.uk
//   - Old Savoy, Northampton: theoldsavoy.co.uk
// Reject these compounds while preserving each bare West End venue match.
// National Theatre of Scotland also needs its full name's "of" variant.
const WE_SLUG_FALSE_POSITIVE_RE = /(^|-)(the-)?other-palace(-|$)|(^|-)alexandra-palace(-|$)|(^|-)(welsh-)?national-theatre-wales(-|$)|(^|-)national-theatre-(of-)?scotland(-|$)|(^|-)welsh-national-opera(-|$)|(^|-)o2-apollo(-|$)|(^|-)apollo-manchester(-|$)|(^|-)manchester-apollo(-|$)|(^|-)lichfield-garrick(-|$)|(^|-)royal-lyceum(-|$)|(^|-)lyceum-edinburgh(-|$)|(^|-)edinburgh-lyceum(-|$)|(^|-)bristol-old-vic(-|$)|(^|-)old-vic-bristol(-|$)|(^|-)exeter-phoenix(-|$)|(^|-)savoy(-theatre)?-monmouth(-|$)|(^|-)monmouth(-theatre)?-savoy(-|$)|(^|-)new-adelphi(-|$)|(^|-)(adelphi(-theatre)?-salford|salford(-theatre)?-adelphi)(-|$)|(^|-)(duchess(-theatre)?-long-eaton|long-eaton(-theatre)?-duchess)(-|$)|(^|-)(novello(-theatre)?-sunninghill|sunninghill(-theatre)?-novello|novello-picture-?house)(-|$)|(^|-)((hammersmith|eventim)-apollo|apollo(-theatre)?-hammersmith)(-|$)|(^|-)((stockport|altrincham)(-theatre)?-garrick|garrick(-theatre)?-(stockport|altrincham))(-|$)|(^|-)(sheffield(-theatre)?-lyceum|lyceum(-theatre)?-sheffield)(-|$)|(^|-)(blyth(-theatre)?-phoenix|phoenix(-theatre)?-blyth)(-|$)|(^|-)(old-savoy|northampton(-theatre)?-savoy|savoy(-theatre)?-northampton)(-|$)/;

/**
 * Extracts a WET-listing post's show title from its rendered title, e.g.
 * "Death Note Reviews: an ambitious..." -> "Death Note". Returns null if the
 * title doesn't match the roundup convention (skip rather than guess).
 */
function titleFromWetPostTitle(rendered) {
  if (!rendered) return null;
  const clean = rendered
    .replace(/&#8217;/g, "'").replace(/&#8211;/g, '–').replace(/&#8216;/g, "'")
    .replace(/&amp;/g, '&').replace(/<[^>]+>/g, '').trim();
  const m = clean.match(/^(.*?)\s+[Rr]eviews?:\s*/);
  return m ? m[1].trim() : null;
}

/**
 * Extracts venue from a WET post's NewsArticle JSON-LD `description`, which
 * consistently reads "A review round up of <show> at <venue>, with ...".
 * Falls back to null (never guesses) if the pattern isn't present.
 */
function venueFromWetDescription(description) {
  if (!description) return null;
  const m = description.match(/\bat\s+(?:the\s+)?([A-Z][A-Za-z0-9'&.‘’ -]*?)(?:,|\s+with\b|\s*\.|\s+where\b|$)/);
  if (!m) return null;
  const venue = m[1].trim();
  return venue.length >= 3 && venue.length <= 60 ? venue : null;
}

/**
 * Fetch WET's recent-roundups listing (category=10, no search param).
 * @param {object} [opts] { fetchJSON, log, perPage }
 * @returns {Promise<Array<{title: string, sourceUrl: string, articlePublishedAt: string|null, wpPostId: number}>>}
 */
async function fetchWetRecentRoundups(opts = {}) {
  if (opts.timeBudget && opts.timeBudget.exceeded()) return [];
  const fetchJSON = opts.fetchJSON || require('./scraper').fetchJSON;
  const log = opts.log || console.log;
  const perPage = opts.perPage || 20;
  const apiUrl = `https://www.westendtheatre.com/wp-json/wp/v2/posts?categories=10&per_page=${perPage}&_fields=id,date,link,title`;
  let posts = [];
  try {
    posts = await fetchJSON(apiUrl);
    if (!Array.isArray(posts)) posts = [];
  } catch (e) {
    log(`  WET listing fetch error: ${(e.message || '').slice(0, 80)}`);
    return [];
  }
  const out = [];
  for (const post of posts) {
    const title = titleFromWetPostTitle(post.title?.rendered);
    if (!title || !post.link) continue;
    out.push({
      title,
      sourceUrl: post.link,
      articlePublishedAt: post.date || null,
      wpPostId: post.id,
    });
  }
  return out;
}

/**
 * Fetch a single WET roundup post's venue + confirmed publish date via its
 * NewsArticle JSON-LD block. Bounded — call only for posts not already
 * matched to an existing show (mirrors extract-aggregator-candidates.js's
 * "cheap classify pre-filter, then only fetch when needed" pattern).
 * @returns {Promise<{venue: string|null, articlePublishedAt: string|null}>}
 */
/**
 * Fetch a page and pull {description, datePublished} out of its first
 * NewsArticle JSON-LD block. Shared by WET (venue lives in `description`)
 * and LBO (needs `datePublished` as the TRUE publish date — see
 * fetchLboArticleDate's docstring for why the sitemap's <lastmod> can't be
 * trusted for this).
 */
async function fetchNewsArticleJsonLd(url, opts = {}) {
  if (opts.timeBudget && opts.timeBudget.exceeded()) return { description: null, datePublished: null };
  const fetchPage = opts.fetchPage || require('./scraper').fetchPage;
  const log = opts.log || console.log;
  try {
    const result = await fetchPage(url, { renderJs: false });
    const html = result && result.content ? result.content : '';
    if (!html) return { description: null, datePublished: null };
    const cheerio = require('cheerio');
    const $ = cheerio.load(html);
    let description = null;
    let datePublished = null;
    $('script[type="application/ld+json"]').each((_, el) => {
      if (description || datePublished) return; // first NewsArticle block wins
      for (const node of parseJsonLd($(el).html())) {
        if (!hasJsonLdType(node, 'NewsArticle')) continue;
        description = node.description || null;
        datePublished = node.datePublished || null;
        break;
      }
    });
    return { description, datePublished };
  } catch (e) {
    log(`  NewsArticle JSON-LD fetch error (${url}): ${(e.message || '').slice(0, 80)}`);
    return { description: null, datePublished: null };
  }
}

async function fetchWetPostVenue(url, opts = {}) {
  const { description, datePublished } = await fetchNewsArticleJsonLd(url, opts);
  return { venue: venueFromWetDescription(description), articlePublishedAt: datePublished };
}

/**
 * Fetch an LBO review page's TRUE publish date via its NewsArticle JSON-LD
 * `datePublished`. Required — do NOT use news-sitemap.xml's <lastmod> as a
 * staleness signal: live-tested 2026-08-14, a 2025-07-11 "Girl from the
 * North Country" review page's sitemap <lastmod> read as recent (whatever
 * last touched the CMS record, not the article date), which would have
 * defeated the promotion staleness gate and could have resurrected a
 * long-closed run as "currently open."
 */
async function fetchLboArticleDate(url, opts = {}) {
  const { datePublished } = await fetchNewsArticleJsonLd(url, opts);
  return { articlePublishedAt: datePublished };
}

/**
 * Does `slug` (a news-sitemap.xml path segment) contain a canonical West End
 * venue name? Returns { venue, remainder, title } — remainder is the slug
 * with the matched venue substring (and adjoining hyphens), the roundup
 * tokens and the venue-noise words removed (see stripGenericVenueWords);
 * title is slugToTitle(remainder) — or null if no canonical venue matches.
 * The slug is diacritic-folded first (title-match.js foldDiacritics) so an
 * accented CMS slug still finds its ASCII WEST_END_VENUES entry, and any
 * non-slug character becomes a separator: LBO's sitemap carries 69 hand-
 * typed slugs like "Review:-HAMLET-at-the-National-Theatre" (live, 2026-09-
 * 28), where the colon glued to "review" defeated the prefix strip and the
 * title came out as "Review: Hamlet".
 */
function matchWestEndVenueFromSlug(slug) {
  if (!slug) return null;
  slug = foldDiacritics(slug).toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '');
  if (WE_SLUG_FALSE_POSITIVE_RE.test(slug)) return null;
  for (const { venue, slug: venueSlug } of VENUE_SLUG_ENTRIES) {
    const idx = slug.indexOf(venueSlug);
    if (idx === -1) continue;
    // Require a hyphen or string boundary on both sides so "vic" doesn't
    // match inside an unrelated word.
    const before = idx === 0 || slug[idx - 1] === '-';
    const afterIdx = idx + venueSlug.length;
    const after = afterIdx === slug.length || slug[afterIdx] === '-';
    if (!before || !after) continue;
    let remainder = stripGenericVenueWords(
      (slug.slice(0, idx) + slug.slice(afterIdx)).replace(/^-+|-+$/g, '').replace(/-{2,}/g, '-')
    );
    // Auditorium strip can expose a fresh edge token ("pride-theatre-dorfman-
    // review" -> "pride-review" -> "pride"), so re-run the edge strip after it.
    if (venue === 'national') remainder = stripGenericVenueWords(stripNationalAuditorium(remainder));
    return { venue, remainder, title: remainder ? slugToTitle(remainder) : '' };
  }
  return null;
}

// Standard English title-case: lowercase these unless they're the first word.
const TITLE_CASE_LOWERCASE = new Set(['of', 'the', 'a', 'an', 'and', 'or', 'to', 'in', 'at', 'for', 'on']);

/** "how-the-other-half-loves" -> "How the Other Half Loves". */
function slugToTitle(slug) {
  const words = slug.split('-').filter(Boolean);
  const title = words
    .map((w, i) => (i > 0 && TITLE_CASE_LOWERCASE.has(w)) ? w : w[0].toUpperCase() + w.slice(1))
    .join(' ');
  // BRO-4567: "richard-ii" must not become "Richard Ii".
  return fixMisCasedRomanNumerals(title).title;
}

/**
 * Fetch LBO's news-sitemap.xml and extract {title, venue} review-roundup
 * candidates via canonical-venue slug matching. No per-article fetch.
 * @param {object} [opts] { fetchPage, log }
 * @returns {Promise<Array<{title: string, venue: string, sourceUrl: string, articlePublishedAt: string|null}>>}
 */
async function fetchLboRecentRoundups(opts = {}) {
  if (opts.timeBudget && opts.timeBudget.exceeded()) return [];
  const fetchPage = opts.fetchPage || require('./scraper').fetchPage;
  const log = opts.log || console.log;
  let xml = '';
  try {
    const result = await fetchPage('https://www.londonboxoffice.co.uk/news-sitemap.xml', { renderJs: false });
    xml = result && result.content ? result.content : '';
  } catch (e) {
    log(`  LBO sitemap fetch error: ${(e.message || '').slice(0, 80)}`);
    return [];
  }
  if (!xml) return [];

  const out = [];
  const urlBlockRe = /<url>([\s\S]*?)<\/url>/g;
  let block;
  while ((block = urlBlockRe.exec(xml)) !== null) {
    const locM = block[1].match(/<loc>([^<]+)<\/loc>/);
    const loc = locM ? locM[1].trim() : null;
    if (!loc || !loc.includes('/news/post/')) continue;
    const slugMatch = loc.match(/\/news\/post\/([^/?#]+)/);
    const rawSlug = slugMatch ? slugMatch[1] : null;
    if (!rawSlug || !/review/i.test(rawSlug)) continue;

    // Roundup prefix/suffix stripping ("review-roundup-", "-review2",
    // "-review-round-up", ...) lives inside matchWestEndVenueFromSlug now
    // (BRO-4204 S4-T9) — one code path for every caller, so a slug the
    // matcher resolves in a test resolves identically here. LBO's CMS appends
    // a bare digit (no hyphen) to a reposted duplicate's slug ("...-review2",
    // BRO-3716) — covered by the matcher's `\d*`.
    const venueMatch = matchWestEndVenueFromSlug(rawSlug);
    if (!venueMatch || !venueMatch.remainder) continue;

    const lastmodM = block[1].match(/<lastmod>([^<]+)<\/lastmod>/);
    out.push({
      title: venueMatch.title,
      venue: venueMatch.venue,
      sourceUrl: loc,
      // NOT a publish date — sitemap <lastmod> tracks whenever the CMS last
      // touched the record, which can read as "fresh" for a page published
      // over a year ago (live-tested 2026-08-14). Kept only as an
      // unconfirmed hint for logging; callers MUST call fetchLboArticleDate
      // for the real date before making any promotion decision.
      sitemapLastmodUnconfirmed: lastmodM ? lastmodM[1] : null,
    });
  }
  return out;
}

module.exports = {
  titleFromWetPostTitle,
  venueFromWetDescription,
  fetchWetRecentRoundups,
  fetchWetPostVenue,
  matchWestEndVenueFromSlug,
  slugToTitle,
  fetchLboRecentRoundups,
  fetchLboArticleDate,
  fetchNewsArticleJsonLd,
};
