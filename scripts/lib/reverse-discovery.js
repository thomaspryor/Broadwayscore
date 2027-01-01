// venue-write-guard-ok: venue here is a name from the checked-in data/uk-regional-venues.json table, passed on as a routing hint; the shows.json write goes through buildRegionalShowEntry -> sanitizeVenueForWrite.
/**
 * Reverse discovery — pure decision functions.
 *
 * Forward discovery asks "what does each listing source say is on?" and can
 * miss shows whose venue/listing is outside every configured path (Midnight
 * at the Never Get, Menier, 2026-07: venue sold via its own ticketing system,
 * absent from TodayTix/OLT/LT.co.uk AND from VENUE_LISTING_PAGES — invisible
 * to every forward path while 14 outlets reviewed it).
 *
 * Reverse discovery inverts the signal: aggregators publish a roundup/show
 * page for every production important enough to be reviewed. Any recent
 * aggregator item whose title matches NO show in shows.json is a
 * missing-show candidate, regardless of where it sells tickets.
 *
 * Sources are fetched by scripts/audit-reverse-discovery.js; this lib owns
 * the parsing + matching so it can be tested against real fixtures without
 * network (CLAUDE.md §15).
 */

const { normalizeTitle } = require('./title-match');
const { decodeHtmlEntities } = require('./text-cleaning');
const { venueLead, titleFromSentence } = require('./guardian-review-title');
const { ukFlagshipVenueFor } = require('./uk-regional-guardian');
const { aliasNorms } = require('./aka-title-match');

// BWW's gnews sitemap double-encodes ampersands, so retain two passes.
function decodeDiscoveryText(s) {
  return decodeHtmlEntities(decodeHtmlEntities(String(s || '')));
}

/**
 * WET roundup post titles: "<Show Title> Reviews: <editorial blurb>" (case
 * varies on "Reviews"). Returns the show title, or null when the post title
 * doesn't follow the per-show roundup shape (season previews, features).
 * Known limit: a PARTIAL format change (some posts in a new shape) passes the
 * CLI's parsed>0 drift guard — only a full format change alarms.
 */
function extractShowTitleFromWetRoundup(postTitle) {
  const decoded = decodeDiscoveryText(postTitle).trim();
  const m = decoded.match(/^(.{2,120}?)\s+reviews?\s*:/i);
  if (!m) return null;
  const title = m[1].trim();
  // "Review Roundup: X" inversions and bare "Reviews" headers have no title.
  if (!title || /^review/i.test(title)) return null;
  return title;
}

/**
 * Guardian stage-review RSS item -> { title, market } or null (BRO-4432).
 *
 * The roundup sources (WET / BWW / Playbill) only cover productions big
 * enough to get a roundup, so fringe London shows (Arcola, Yard, Theatre503,
 * New Diorama) reviewed by the Guardian never reached reverse discovery. The
 * Guardian's theatre-reviews feed is a single critic review per item, which
 * is itself proof a reviewed production exists.
 *
 * Headline shapes: "<Title> review – <standfirst>", "<Title> – review: ..." and, since autumn 2026, a plain
 * sentence, read by guardian-review-title.js. The standfirst's bold theatre line decides the market when there is one.
 * Market: 'west-end' for a London production (a "London" or London-venue
 * keyword tag, or the Guardian's own "-london" slug suffix), 'nyc' for New York (Broadway /
 * Off-Broadway / New York tags, or a new-york slug), 'uk-regional' (plus
 * `venue`) for a flagship house in data/uk-regional-venues.json (BRO-4923).
 * Anything else (other UK regional, Edinburgh, tours, schools tours) returns null: no catalogue
 * market to check it against. The URL is only a routing signal here, never
 * metadata written to a show (CLAUDE.md §3).
 *
 * @param {{title?:string, link?:string, categories?:string[]}} item
 * @returns {{title:string, market:'west-end'|'nyc'|'uk-regional', venue?:string}|null}
 */
// "review" must be followed by a dash/colon or the end, so "The Review Show
// review – ..." yields "The Review Show", not "The".
const GUARDIAN_REVIEW_TITLE_RE = /^(.{2,120}?)\s+(?:[\u2013\u2014-]\s+)?review\s*(?:[\u2013\u2014:-]|$)/i;
// Not "US theater": that tag also covers Chicago, LA and regional US houses.
const GUARDIAN_NYC_TAGS = new Set(['broadway', 'off-broadway', 'new york']);
// Guardian keyword tags for London houses whose reviews often carry no
// "London" tag or slug suffix (Tru at the Menier, 2026-09-27).
const GUARDIAN_LONDON_VENUE_TAGS = new Set([
  'west end', 'national theatre', 'old vic', 'young vic', 'royal court', 'almeida theatre',
  'donmar warehouse', 'bridge theatre', "shakespeare's globe", 'barbican', 'menier chocolate factory',
  'arcola theatre', 'kiln theatre', 'southwark playhouse', 'hampstead theatre', 'bush theatre',
  'soho theatre', 'orange tree theatre', 'park theatre', 'theatre503', 'finborough theatre',
  'yard theatre', 'new diorama theatre', 'jermyn street theatre', "king's head theatre",
  'lyric hammersmith', 'battersea arts centre', 'gate theatre', 'hackney empire',
  'riverside studios',
]);
function extractGuardianReview(item) {
  if (!item || !item.title) return null;
  const decoded = decodeDiscoveryText(item.title).replace(/\s+/g, ' ').trim();
  const m = decoded.match(GUARDIAN_REVIEW_TITLE_RE);
  let title = m ? m[1].replace(/[\s\u2013\u2014:-]+$/, '').trim() : '';
  if (m && (!title || /^review/i.test(title))) return null;
  let alsoAs = null;
  let slugTokens = [];
  try {
    const parts = new URL(item.link).pathname.split('/').filter(Boolean);
    // The theatre+tone feed also carries cross-tagged film/TV/music reviews
    // ("Frank and Percy", /film/): only the stage section is a production
    // review (BRO-4689). A link that fails to parse falls through to tags.
    if (parts[0] && parts[0] !== 'stage') return null;
    slugTokens = (parts.pop() || '').toLowerCase().split('-');
  } catch { /* no/invalid link: tags alone decide */ }
  const tags = (item.categories || [])
    .map(c => decodeDiscoveryText(String(c)).replace(/[\u2018\u2019]/g, "'").trim().toLowerCase());
  const lead = venueLead(item.description);
  if (!title) {
    // A sentence headline (BRO-10515). Stand-up and ballet share the stage section; only theatre is ours.
    if (!tags.includes('theatre')) return null;
    const read = titleFromSentence({ headline: decoded, description: item.description, slug: slugTokens.join('-'), tags });
    if (!read) return null;
    title = read.title;
    alsoAs = read.alsoAs;
  }
  if (lead) {
    // The bold theatre line says where it was seen, so it outranks tags: the RSC is tagged on its tours too.
    if (/\blondon\b/i.test(lead)) return { title, market: 'west-end', lead, ...(alsoAs ? { alsoAs } : {}) };
    if (/\b(?:new york|broadway|brooklyn|manhattan)\b/i.test(lead)) return { title, market: 'nyc', ...(alsoAs ? { alsoAs } : {}) };
    const house = ukFlagshipVenueFor({ slug: `review ${lead}` });
    if (house) return { title, market: 'uk-regional', venue: house.venue };
    // A town we do not cover. A bare name ("Old Vic") says too little, so the tags below decide.
    if (lead.includes(',')) return null;
  }
  if (tags.includes('london') || slugTokens.includes('london') || tags.some(t => GUARDIAN_LONDON_VENUE_TAGS.has(t))) {
    return { title, market: 'west-end', ...(lead ? { lead } : {}), ...(alsoAs ? { alsoAs } : {}) };
  }
  const slug = slugTokens.join('-');
  if (tags.some(t => GUARDIAN_NYC_TAGS.has(t)) || /(^|-)new-york(-|$)/.test(slug)) return { title, market: 'nyc', ...(alsoAs ? { alsoAs } : {}) };
  // Flagship UK house outside London (RSC, Chichester, ...): the noteworthy-
  // regional trigger (BRO-4923). Checked AFTER London so an RSC run at the
  // Barbican stays a West End item. Every other regional UK review is still
  // dropped (null) — the venue table is the "noteworthy" filter.
  const uk = ukFlagshipVenueFor({ tags, slug });
  if (uk) return { title, market: 'uk-regional', venue: uk.venue };
  return null;
}

/**
 * Is the Guardian reader going blind? `seen` counts the recent reviews (items whose standfirst opens with a theatre),
 * `read` the ones a title came out of. The old alarm asked only whether any headline said "review", so two leftovers
 * of twenty kept it quiet for months (BRO-10515).
 */
function guardianReaderBlind({ seen, read, stage = 0 }) {
  // Most of this feed is reviews with a theatre line (17 of 20 on 1 Jan 2027). Nearly none left means the markup moved.
  return (seen >= 5 && read < seen / 2) || (stage >= 8 && seen < stage / 4);
}

/** { seen, read } for one feed item: does it carry a theatre line, and did a title come out of it (whatever the town)? */
function guardianReadable(item) {
  const lead = venueLead(item && item.description);
  const tags = ((item && item.categories) || []).map((c) => decodeDiscoveryText(String(c)).trim().toLowerCase());
  const stage = /\/stage\//.test((item && item.link) || '') && tags.includes('theatre');
  if (!lead || !stage) return { stage, seen: false, read: false };
  const headline = decodeDiscoveryText(item.title).replace(/\s+/g, ' ').trim();
  const slug = (item.link || '').split('?')[0].split('/').filter(Boolean).pop();
  return { stage, seen: true, read: GUARDIAN_REVIEW_TITLE_RE.test(headline) || !!titleFromSentence({ headline, description: item.description, slug, tags }) };
}

/**
 * Guardian RSS XML -> [{ title, link, pubDate, description, categories }] (raw strings;
 * extractGuardianReview decodes entities).
 * @param {string} xml
 */
function parseGuardianReviewsRss(xml) {
  const field = (it, tag) => ((it.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`)) || [])[1] || '').trim();
  return [...String(xml || '').matchAll(/<item>([\s\S]*?)<\/item>/g)].map(([, it]) => ({
    title: field(it, 'title'),
    link: field(it, 'link'),
    pubDate: field(it, 'pubDate'),
    description: field(it, 'description'),
    categories: [...it.matchAll(/<category[^>]*>([^<]*)<\/category>/g)].map(m => m[1]),
  }));
}

/**
 * BWW Google-News sitemap <n:title> values are "Review Roundup: TITLE, ..."
 * for opening-night roundups (the format audit-reverse-discovery.js needs),
 * mixed with syndication-shaped titles for non-stage content (a movie/TV
 * tie-in "comes to" theaters, not a new production). Returns the show title,
 * or null when the title isn't a per-show roundup, or names non-stage media.
 */
// Non-stage-production mentions (film/streaming tie-ins) aren't a missing
// show even though they're formatted as a roundup headline. Exported so the
// caller can distinguish "deliberately filtered" from "format drift" when a
// window's only roundup-shaped titles happen to be tie-ins.
const BWW_NON_STAGE_TIE_IN_RE = /\b(movie theaters?|film adaptation|now streaming|on netflix|the big screen|in theaters)\b/i;
function isBwwNonStageTieIn(rawTitle) {
  return BWW_NON_STAGE_TIE_IN_RE.test(rawTitle);
}

// This source is scoped to NYC (see audit-reverse-discovery.js's hardcoded
// market: 'nyc') but the feed itself is not NYC-exclusive — West End/tour/
// regional roundups share the same "Review Roundup: TITLE, ..." shape.
//
// "West End" is deliberately NOT matched when immediately followed by
// Theatre/Theater: The West End Theatre is a real Off-Broadway house at
// 263 W 86th St, and dropping it would silently lose a genuine NYC miss.
// "London" is only a signal after a preposition ("at/in/to London") — a bare
// \blondon\b would swallow real titles such as LONDON ROAD.
const BWW_NON_NYC_RE = /\b(?:west end(?!\s+theat(?:re|er))|(?:in|at|to|from)\s+london|national tour|north american tour|on tour|touring production|the muny|us tour|(?:launches|opens|kicks\s+off|begins|embarks\s+on|starts)\b.{0,60}\b(?:tour|leg)\b(?!\s+(?:de\s+force|theat|hall))|anniversary\s+tour)\b/i;
function isBwwNonNycRoundup(rawTitle) {
  return BWW_NON_NYC_RE.test(rawTitle);
}

// Headline shapes that put the show title AFTER a lead-in phrase rather than
// first ("What Did the Critics Think of X?"). Stripped before separator
// splitting so the title isn't buried in the lead-in.
const BWW_LEADIN_RE = /^What\s+Did\s+(?:the\s+)?Critics\s+Think\s+O(?:f|n)\s+/i;

/**
 * BWW status tail "Donna Vivino-Led KILGALLEN is Now Playing" (BRO-9134): the show was catalogued but the
 * headline's "is Now Playing" stopped the caps-tail match, so the health row read "missing" for days.
 */
function stripNowPlayingTail(title) {
  const t = String(title || '').replace(/\s+(?:is|are)\s+Now\s+(?:Playing|Open)\s*$/i, '').trim();
  return t || String(title || '');
}

/**
 * BRO-9341: BWW headlines carry a status verb before the market ("X Returns Off-Broadway", "X Arrives on Broadway").
 * The verb is only a status word when the market tail directly follows it, so a title that merely ends in the same
 * word ("Dance Moves", no tail) is untouched, and the result must keep at least one word.
 */
const STATUS_VERB_TAIL_RE = /\s+(?:Returns?|Arrives?|Debuts?|Premieres?|Lands?)$/; // Title-case only: an ALL-CAPS "RETURNS" is part of the title
function stripStatusVerbBeforeMarket(title, remainder) {
  if (!/^\s+(?:Off-Broadway|on\s+Broadway)(?=[\s:]|$)/i.test(String(remainder || ''))) return title;
  const stripped = String(title || '').replace(STATUS_VERB_TAIL_RE, '').trim();
  return stripped && !/^(?:the|a|an)$/i.test(stripped) ? stripped : title;
}

function extractShowTitleFromBwwRoundup(rawTitle) {
  const decoded = decodeDiscoveryText(rawTitle).trim();
  const m = decoded.match(/^Review\s+Roundup:\s*(.+)$/i);
  if (!m) return null;
  let rest = m[1].trim();
  if (!rest) return null;
  if (isBwwNonStageTieIn(rest) || isBwwNonNycRoundup(rest)) return null;
  rest = rest.replace(BWW_LEADIN_RE, '').trim();
  if (!rest) return null;
  // Keyword separators are tried before a bare comma — a bare comma is only
  // treated as a title boundary when it's immediately followed by one of the
  // "who's in it" words, matching the real "TITLE, Starring ..." shape.
  // Otherwise titles with internal commas (OH, MARY!, GOOD NIGHT, AND GOOD
  // LUCK) would get truncated at the first comma.
  //
  // Venue tails split ONLY via an opening verb ("Opens at the Majestic").
  //
  // A standalone " at the " branch was tried and REVERTED (2026-07-26): real
  // catalogued titles contain it, and truncating them is worse than leaving a
  // venue tail on. Two verified harms, both from data/shows.json:
  //   "MIDNIGHT AT THE NEVER GET" -> "MIDNIGHT", which then exact-matches the
  //     unrelated show "Midnight" and SILENTLY SUPPRESSES a real missing show
  //     — and Midnight at the Never Get is the originating miss this whole
  //     detector was built for (task #281).
  //   "HUGO MARCHAND | ARTISTS AT THE CENTER" (open, off-broadway) ->
  //     "HUGO MARCHAND | ARTISTS", a false "missing show" alert.
  // A venue-word tail check doesn't save it either — "Center" IS a venue word.
  // Leaving a tail on costs at most one noisy candidate; truncating loses real
  // shows silently, so the asymmetry favors under-splitting.
  //
  // A bare market tail ("AMERICA, WHO HURT YOU? Off-Broadway", "THE HOLES
  // Off-Broadway at The Wild Project") IS split: it's the market word, not a
  // venue, and left on it turned two tracked, reviewed shows into false
  // missing-show candidates (2026-09-27). Hyphenated "Off-Broadway" only —
  // the headline form — so a title word like "off broadway" in prose stays.
  // "<Actor> & <Actor> in SHOW": names-first headline (Hay Fever, 2026-10).
  // Only when BOTH sides of the &/and are capitalised full names (2-4 tokens each), so titles
  // like "Dancing and Singing in the Rain" are left alone.
  const actorLead = rest.match(
    /^(?:[A-Z][\w.'’-]*\s+){2,4}(?:&|and)\s+(?:[A-Z][\w.'’-]*\s+){2,4}in\s+(.+)$/
  );
  if (actorLead) rest = actorLead[1].trim();
  // "<Person> Returns to Broadway in SHOW": the returning subject is a star,
  // not the show ("Billy Crystal Returns to Broadway in 860", BRO-4689). Only
  // for a 2-4 word Title-case name lead and a BWW-style caps/number tail, so
  // "MAMMA MIA! Returns to Broadway" and "Kimberly Akimbo Returns to Broadway
  // in March" still split at the verb below.
  const personLead = rest.match(
    /^(?:[A-Z][a-z][\w.'’-]*\s+){1,3}[A-Z][a-z][\w.'’-]*\s+(?:Returns?|Comes?|Heads?)\s+to\s+(?:Broadway|Off-Broadway)\s+in\s+([A-Z0-9][^a-z]*)$/
  );
  if (personLead) rest = personLead[1].trim();
  const sep = rest.match(
    /^(.{2,80}?)(?:,\s*(?:Starring|Featuring|With)\b|\s+(?:Launches|World\s+Premiere(?!\s+of\b))\b|\s+-\s+All\s+the\s+Reviews|\s+(?:Opens?\b|Comes?\s+to|Starring|Begins|Returns?\s+to|Transfers?\s+to)\b|\s+(?:Off-Broadway|on\s+Broadway)(?=[\s:]|$))/i
  );
  let title = stripNowPlayingTail((sep ? sep[1] : rest).trim());
  // BRO-9341: "SPRING AWAKENING Returns Off-Broadway" split at the market tail and left the status verb on
  // ("SPRING AWAKENING Returns"), so the roundup never matched the catalogued show: no review evidence, a false
  // missing-show candidate, and the show was never polled. Strip the verb only when the market tail follows it.
  title = stripStatusVerbBeforeMarket(title, sep ? rest.slice(sep[1].length) : '');
  // A lead-in article alone is not a title ("The World Premiere of X"): keep the full text.
  if (/^(?:the|a|an)$/i.test(title)) title = rest.trim();
  return title || null;
}

/**
 * Playbill review-roundup headlines: "Reviews: What Do (the) Critics Think of
 * <Show> (Off-Broadway|on Broadway|…)?" (RSS <title> / article <h1> shape —
 * live example 2026-07-28: "Reviews: What Do Critics Think of Cat Cohen's
 * Broad Strokes Off-Broadway?"). Returns the show phrase with the market tail
 * stripped, or null for non-roundup headlines. The phrase may carry a
 * possessive lead-in ("Cat Cohen's Broad Strokes" for the show "Cat Cohen:
 * Broad Strokes") — callers should match via titleCandidates(), which adds a
 * possessive-stripped variant.
 */
const PLAYBILL_ROUNDUP_RE = /^Reviews?:\s*What\s+D(?:o|oes|id)\s+(?:the\s+)?Critics?\s+Think\s+of\s+(.+?)\s*\??$/i;
const PLAYBILL_MARKET_TAIL_RE = /\s+(?:off[- ]broadway|on\s+broadway|off[- ]west\s+end|(?:in|on)\s+the\s+west\s+end|in\s+london)$/i;

// Non-NYC Playbill roundups must be DROPPED before matching, not just have
// their tail stripped — "Evita in the West End" would otherwise strip to
// "Evita" and attach evidence to the catalogued BROADWAY Evita (QA ship-check
// finding, verified live: resolved to evita-2026/upcoming). Playbill's WE
// coverage is redundant with the WET roundup source anyway.
const PLAYBILL_NON_NYC_RE = /\b(?:west\s+end(?!\s+theat(?:re|er))|in\s+london|(?:national|us|uk)\s+tour|on\s+tour)\b/i;
function isPlaybillNonNycRoundup(rawTitle) {
  const decoded = decodeDiscoveryText(rawTitle);
  const m = decoded.match(PLAYBILL_ROUNDUP_RE);
  return !!(m && PLAYBILL_NON_NYC_RE.test(m[1]));
}

function extractShowTitleFromPlaybillRoundup(rawTitle) {
  const decoded = decodeDiscoveryText(rawTitle).trim();
  const m = decoded.match(PLAYBILL_ROUNDUP_RE);
  if (!m) return null;
  let rest = m[1].trim();
  // Strip stacked market tails ("X Off-Broadway", "X on Broadway").
  for (let i = 0; i < 2; i++) {
    const next = rest.replace(PLAYBILL_MARKET_TAIL_RE, '').trim();
    if (next === rest) break;
    rest = next;
  }
  // "the New Musical X" / "the New Play X" lead-ins occasionally prefix titles.
  rest = rest.replace(/^the\s+new\s+(?:musical|play|revival\s+of)\s+/i, '').trim();
  return rest || null;
}

/**
 * newyorktheater.me's monthly "New York Theater Openings" post (WP REST API
 * content.rendered) lists shows under per-day <h2>Month Day</h2> headers.
 * Each show is its own <p class="wp-block-paragraph">: an emoji marker (no
 * ASCII letters — 🟩, 🟦, 🌙 🆓, 🟧🇺🇸, ⬜️, 🎶, …; a 🇺🇸 flag marks a
 * touring/regional entry outside the five boroughs — see isNytheaterOutOfTown),
 * then a <a href> around the title (sometimes wrapped in <strong> — "The
 * Festival", 2026-08-14), then
 * "&nbsp;(Venue)" before a <br> and description text. Interspersed <figure>
 * image blocks between headers and paragraphs are ignored by the <h2>-split.
 */
const NYT_MONTH_HEADER_RE = /^(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2})$/i;
const NYT_TITLE_LINK_RE = /^([\s\S]*?)(?:<strong>)?<a\s+href="([^"]+)"[^>]*>([^<]*)<\/a>(?:<\/strong>)?/;

/**
 * newyorktheater.me marks touring/regional entries (outside the five
 * boroughs) with a 🇺🇸 flag alongside the color-code emoji in the lead
 * marker — e.g. "The Festival" at Hutton Brickyards in Kingston, N.Y.
 * (verified live, 2026-08 post; would otherwise false-alarm as a missing
 * NYC show — ship-check finding, task #997). Unlike BWW/Playbill, which
 * filter on title-text keywords, this source's own emoji lead already
 * carries the market signal the parser reads for title detection anyway.
 */
function isNytheaterOutOfTown(leadMarker) {
  return /🇺🇸/.test(leadMarker || '');
}

/**
 * Parse one show paragraph's inner HTML. Returns null when the paragraph
 * isn't a title paragraph at all (plain description/date text — these never
 * open with a link). Returns { title, url, venue: null } when a title link
 * WAS found but the venue parenthetical couldn't be — the caller treats a
 * matched title with a null venue as drift (see extractOpeningsFromNytheaterPost).
 * outOfTown is true when the lead marker carries the 🇺🇸 non-NYC flag — the
 * caller drops these from results without counting them as drift.
 */
function parseNytheaterEntryParagraph(pInner) {
  const m = String(pInner || '').match(NYT_TITLE_LINK_RE);
  if (!m) return null;
  const lead = decodeDiscoveryText(m[1]).trim();
  // A genuine title paragraph's lead-in is emoji/whitespace only. Prose
  // lead-ins (rare, but body paragraphs never start with a link at all in
  // this format) would carry ASCII letters — treat those as "not a title
  // paragraph" rather than mis-parsing narrative text as a show entry.
  if (!lead || /[A-Za-z]/.test(lead)) return null;
  const url = m[2];
  const title = decodeDiscoveryText(m[3]).trim();
  if (!title) return null;
  const rest = String(pInner).slice(m[0].length);
  // Venue is expected immediately after the title link, separated only by
  // whitespace/entities (&nbsp;) — never by another tag. A tag intervening
  // here (the Gutenberg-drift shape: venue moved into a nested <em>/<span>)
  // fails this match, surfacing as venue: null.
  const venueMatch = rest.match(/^[^(<]{0,20}\(([^()<]*)\)/);
  const venue = venueMatch ? decodeDiscoveryText(venueMatch[1]).trim() : null;
  return { title, url, venue: venue || null, outOfTown: isNytheaterOutOfTown(lead) };
}

/**
 * Structural fingerprint of the post's content.rendered — counts of the tags
 * the parser depends on. Independent of parseNytheaterEntryParagraph's own
 * matching, so a drift fixture whose <p class="wp-block-paragraph"> entries
 * moved into a <ul>/<li> shape produces a visibly different signature even
 * in cases the per-entry null-venue check doesn't catch.
 *
 * NOT wired as a runtime guard (ship-check finding, task #997) — it exists
 * so tests can pin the real fixture's shape and assert a drift fixture's
 * differs, matching this card's S1-T3 spec. A PARTIAL structural change (one
 * entry's <p> converted to <li>, others untouched) still passes silently at
 * runtime: totalMatched stays >0 from the surviving entries, so the
 * "0 parsed" throw in extractOpeningsFromNytheaterPost doesn't fire. This is
 * the same accepted "known limit" the WET/BWW comments already call out —
 * only a FULL format change alarms.
 */
function nytheaterOpeningsTagSignature(contentHtml) {
  const html = String(contentHtml || '');
  const h2 = (html.match(/<h2[^>]*>/g) || []).length;
  const para = (html.match(/<p class="wp-block-paragraph">/g) || []).length;
  const anchors = (html.match(/<a\s+href="/g) || []).length;
  const li = (html.match(/<li[^>]*>/g) || []).length;
  return `h2:${h2}|p:${para}|a:${anchors}|li:${li}`;
}

/**
 * Parse a newyorktheater.me openings post (WP REST API post object: { date,
 * content: { rendered } }) into show entries: [{ title, venue, url, month,
 * day, date }]. date is an ISO YYYY-MM-DD resolved against post.date via
 * resolveDate (post.date is always same-month-ish as its own headers, so the
 * default closest-year window is sufficient), or null when post.date is absent.
 *
 * THROWS (not filters) on format drift, mirroring audit-reverse-discovery.js's
 * WET/BWW/Playbill sources — a silently-empty result here would read as "a
 * quiet month" instead of "the parser broke":
 *   - a matched title paragraph with no extractable venue (nested-tag drift)
 *   - at least one date header found but zero entries parsed at all (full
 *     structure change — the WET/BWW "known limit" applies here too: a
 *     PARTIAL drift where some entries still parse will not alarm)
 */
function extractOpeningsFromNytheaterPost(post) {
  const html = (post && post.content && post.content.rendered) || '';
  const referenceDate = post && post.date;
  const parts = html.split(/<h2[^>]*>([\s\S]*?)<\/h2>/);
  const entries = [];
  let datePatternMatches = 0;
  // Counts every matched title paragraph, NYC or out-of-town — the drift
  // guard below needs this (not entries.length) so a month whose only
  // openings happen to be out-of-town doesn't false-alarm as "0 parsed".
  let totalMatched = 0;
  for (let i = 1; i < parts.length - 1; i += 2) {
    const header = decodeDiscoveryText(parts[i]).trim();
    const hm = header.match(NYT_MONTH_HEADER_RE);
    if (!hm) continue; // e.g. the trailing "*Opening Night" key header
    datePatternMatches++;
    const month = hm[1];
    const day = parseInt(hm[2], 10);
    const body = parts[i + 1];
    const ps = [...body.matchAll(/<p class="wp-block-paragraph">([\s\S]*?)<\/p>/g)];
    for (const [, pInner] of ps) {
      const parsed = parseNytheaterEntryParagraph(pInner);
      if (!parsed) continue; // not a title paragraph — description/date text
      if (!parsed.venue) {
        throw new Error(
          `newyorktheater.me openings drift: matched title "${parsed.title}" (${month} ${day}) with no venue parenthetical — venue likely moved into a nested tag`
        );
      }
      totalMatched++;
      if (parsed.outOfTown) continue; // deliberately filtered, not drift — see isNytheaterOutOfTown
      const date = referenceDate ? resolveDate(`${month} ${day}`, referenceDate) : null;
      entries.push({ title: parsed.title, venue: parsed.venue, url: parsed.url, month, day, date });
    }
  }
  if (datePatternMatches > 0 && totalMatched === 0) {
    throw new Error(`newyorktheater.me openings drift: ${datePatternMatches} date header(s) found, 0 show entries parsed — post structure changed`);
  }
  return entries;
}

/**
 * Match-candidate strings for a source-derived title. Adds a
 * possessive-stripped variant ("Cat Cohen's Broad Strokes" → "Cat Cohens…" is
 * handled by normalizeTitle, but "Cohen's" vs the catalogued "Cohen:" needs
 * the apostrophe-s REMOVED, not folded). Both variants are tried by callers.
 */
function titleCandidates(title, opts = {}) {
  const out = [title];
  const noTail = stripNowPlayingTail(title);
  if (noTail !== title) out.push(noTail);
  const stripped = String(title || '').replace(/[’'‘]s\b/g, '');
  if (stripped !== title) out.push(stripped);
  // "Tartuffe (Remixed)": normalizeTitle drops the parenthetical (venue noise
  // elsewhere), but the catalogue title is "Tartuffe Remixed". Try the
  // parens-flattened form too.
  const flat = String(title || '').replace(/[()]/g, ' ').replace(/\s+/g, ' ').trim();
  if (flat !== title && !out.includes(flat)) out.push(flat);
  const tail = capsTitleTail(noTail);
  if (tail && !out.includes(tail)) out.push(tail);
  // BWW typography only (opts.capsRun): other sources' caps words ("ABBA Voyage review") are not titles.
  const run = opts.capsRun ? capsTitleRun(title) : null;
  if (run && !out.includes(run)) out.push(run);
  return out;
}

/**
 * BRO-9707: the phrasing-independent BWW title signal. BWW sets the show title
 * in capitals and wraps it in free marketing copy, and every new wrapper ("X at
 * Irish Rep", "Y-Led X is Now Playing", "Z Stars in X at CSC", "X Opens ...
 * Tour") read as a missing show until someone wrote a regex for that one
 * phrasing (BRO-4689, 8149, 9134, 9341, 9668, 9841). This returns the capital
 * run wherever it sits, so the next phrasing needs no new regex.
 *
 * Returns the run, or null. Safety limits:
 *  - exactly ONE qualifying run (4+ capital letters) in the headline: "HAMILTON
 *    Alum Stars in NEW SHOW" is ambiguous and must not hide NEW SHOW;
 *  - the headline has lowercase words outside the run (an all-caps title is
 *    already its own candidate; "MIDNIGHT AT THE NEVER GET" is never split);
 *  - at most 8 words before the run (4 for a one-word run);
 *  - not followed by "at" (venue tail: venueTailShowId decides), a role word
 *    ("HAMILTON Alum Leads New Play") or a "(Play)" qualifier;
 *  - BWW callers only (titleCandidates opts.capsRun).
 *  - no ":" inside or right after the run ("DRACULA: A Comedy of
 *    Terrors" is its own show, not "Dracula").
 * A false match still needs an exact catalogued title under the caller's
 * normal rules (non-closed for BWW), like every other candidate.
 */
const CAPS_RUN_ROLE_RE = /^(?:alum(?:s|ni|na|nus)?|stars?|creators?|composers?|writers?|directors?|producers?|vets?|veterans?|cast|team|actors?|actress(?:es)?|favorites?|originals?|breakout|scribe|playwright|songwriters?|lyricists?|choreographers?)\b/i;
function capsTitleRun(title) {
  const tokens = decodeDiscoveryText(String(title || '')).trim().split(/\s+/).filter(Boolean);
  if (tokens.length < 2) return null;
  const isCaps = (t) => !/[a-z]/.test(t) && /[A-Z0-9]/.test(t);
  const runs = [];
  for (let i = 0; i < tokens.length;) {
    if (!isCaps(tokens[i])) { i++; continue; }
    let j = i;
    while (j < tokens.length && (isCaps(tokens[j]) || /^[&+|/–—-]$/.test(tokens[j]))) j++;
    while (j > i && !/[A-Z0-9]/.test(tokens[j - 1])) j--; // no dangling "&"
    runs.push({ start: i, end: j });
    i = Math.max(j, i + 1);
  }
  const qualifying = runs.filter((r) => (tokens.slice(r.start, r.end).join(' ').match(/[A-Z]/g) || []).length >= 4);
  if (qualifying.length !== 1) return null;
  const { start } = qualifying[0];
  let { end } = qualifying[0];
  while (end - start > 1 && /^[A-Z]$/.test(tokens[end - 1])) end--; // "HAMILTON A Musical": the "A" opens the subtitle
  if (start === 0 && end === tokens.length) return null;
  // A one-word run is the riskier guess: same 4-word lead limit as capsTitleTail.
  if (start > (end - start === 1 ? 4 : 8)) return null;
  // "SHOW at Venue": only the venue can prove where the title ends ("MIDNIGHT at the Never Get" is
  // not the show Midnight), so leave it to venueTailShowId's venue proof (row-only, BRO-8149).
  if (/^(?:at|@)$/i.test(tokens[end] || '')) return null;
  // The run names a person's credit, not the reviewed show ("HAMILTON Alum Leads New Play"), or carries a
  // qualifier the catalogue keeps apart ("REDWOOD (Play)").
  if (tokens[end] && (CAPS_RUN_ROLE_RE.test(tokens[end]) || /^\(/.test(tokens[end]))) return null;
  // A colon inside or right after the run marks a subtitle the caps run only half-covers.
  if (tokens.slice(start, end).some((t) => /:$/.test(t)) || (tokens[end] && /^:/.test(tokens[end]))) return null;
  const run = tokens.slice(start, end).join(' ').replace(/[,;]$/, '').trim();
  return run || null;
}

/**
 * BWW headlines set the show title in capitals after a mixed-case lead:
 * "Nick Blaemire's SOON", "Gaten Matarazzo in RENT?", "All-Male AS YOU LIKE
 * IT" (BRO-4689: all three were catalogued but read as missing for days).
 * Returns that capitalised tail, or null. Limits keep it from inventing
 * matches: a lead of at most 4 words that has lowercase letters, and a tail
 * of at least 4 letters with no lowercase at all (so "RSC"/"BAM" never count).
 */
function capsTitleTail(title) {
  const m = String(title || '').trim().match(/^(\S.*?)\s+([A-Z0-9][^a-z]*)$/);
  if (!m) return null;
  const [, lead, tail] = m;
  if (!/[a-z]/.test(lead) || lead.split(/\s+/).length > 4) return null;
  if ((tail.match(/[A-Z]/g) || []).length < 4) return null;
  return tail.trim();
}

/**
 * Possessive author lead: "TS Eliot’s Murder in the Cathedral" (Guardian)
 * for the catalogued "Murder in the Cathedral" (BRO-4689). Dropping a lead
 * can erase identity ("James Joyce's The Dead" is its own closed musical;
 * "Shakespeare's Romeo and Juliet" may be a new revival), so it only counts
 * when: the full title is not itself catalogued, the rest is multi-word,
 * and the rest EXACTLY equals (no year/market-stripped variant) the title of
 * exactly one live show. Returns that show id, or null.
 */
const POSSESSIVE_LEAD_STOP = new Set(['it', 'who', 'that', 'what', 'here', 'there', 'let', 'he', 'she', 'one', 'everyone', 'nobody', 'somebody']);
function possessiveLeadShowId(title, index, asOf) {
  const m = String(title || '').trim().match(/^([A-Z][\w.\-]*(?:\s+[A-Z][\w.\-]*){0,2})[’'‘]s\s+(.+)$/);
  if (!m || POSSESSIVE_LEAD_STOP.has(m[1].toLowerCase())) return null;
  const rest = normalizeTitle(m[2]);
  if (!rest || !rest.includes(' ') || rest.length < 6) return null;
  for (const cand of titleCandidates(title)) {
    const n = normalizeTitle(cand);
    if (n && [...titleVariants(n)].some((v) => index.exact.has(v))) return null;
  }
  const entries = ((index.statusByVariant && index.statusByVariant.get(rest)) || [])
    .filter((e) => e.full && e.id && e.status && !isClosedAsOf(e, asOf));
  const ids = new Set(entries.map((e) => e.id));
  return ids.size === 1 ? [...ids][0] : null;
}

/**
 * BRO-8149 (HEALTH ROW ONLY: health-check's still-missing predicate; NOT used by resolveMatchedShowId/titleMatchesIndex,
 * so no review evidence is attached and no candidate is dropped from the audit): a BWW roundup headline "THE GOOD THIEF at Irish Repertory Theatre" carries the venue as a tail, which
 * the extractor deliberately does not split (a bare " at the " split truncates real titles, see the 2026-07-26
 * revert in extractShowTitleFromBwwRoundup). Resolve it here instead, where the venue can prove the split: the
 * head must be exactly one non-closed catalogued title AND that show's venue must contain the tail (or the
 * reverse). "MIDNIGHT AT THE NEVER GET" -> head "midnight" matches the show Midnight, but its venue is not
 * "the never get", so nothing is suppressed.
 */
const VENUE_GENERIC_WORDS = new Set(['the', 'theatre', 'theater', 'center', 'centre', 'playhouse', 'stage', 'broadway', 'hall', 'house', 'arts', 'of', 'and', 'for', 'at', 'company']);
const VENUE_PLACEHOLDER_RE = /\b(?:tour|tba|tbd|various|multiple|undisclosed)\b/;
/** Whole-word venue match on the distinctive words only ("theatre"/"center"/"playhouse" prove nothing). */
function venueWordsMatch(tail, venue) {
  if (!venue || VENUE_PLACEHOLDER_RE.test(venue)) return false;
  const words = (v) => new Set(v.split(/\s+/).filter((w) => w && !VENUE_GENERIC_WORDS.has(w)));
  const T = words(tail);
  const V = words(venue);
  if (!T.size || !V.size) return false;
  const common = [...T].filter((w) => V.has(w));
  if (!common.length || common.join('').length < 5) return false;
  // Equal word sets only: "Palace Theatre London" must not match a catalogued New York "Palace Theatre".
  return common.length === T.size && common.length === V.size;
}

/** A one-word ":" head is weak proof, so the roundup must also fall in that run's opening weeks ([-3, +21] days). */
function openedNear(e, asOf) {
  return Boolean(e.openingDate && asOfDay(asOf) && e.openingDate <= asOfDay(asOf, 3) && e.openingDate >= asOfDay(asOf, -21));
}

function venueTailShowId(title, index, asOf) {
  const t = String(title || '');
  const re = /\s+at\s+/gi;
  let m;
  const ids = new Set();
  while ((m = re.exec(t))) {
    const rawHead = t.slice(0, m.index);
    const tail = normalizeTitle(t.slice(m.index + m[0].length).replace(/^the\s+/i, ''));
    if (!tail || tail.length < 5) continue;
    // BRO-9707: the head may carry a lead ("Grace McLean Stars in PENELOPE"); its caps title counts too.
    const heads = new Set(titleCandidates(rawHead, { capsRun: true }).map((c) => normalizeTitle(c)).filter(Boolean));
    for (const e of [...heads].flatMap((h) => [...((index.statusByVariant && index.statusByVariant.get(h)) || []), ...((index.shortHeads && index.shortHeads.get(h)) || []).filter((x) => openedNear(x, asOf))])) {
      if (!e.full || !e.id || !e.status || isClosedAsOf(e, asOf) || !e.venue) continue;
      // A stale 'open' row (past its closing date) is judged exactly like a closed one.
      if (e.closingDate && e.closingDate < new Date().toISOString().slice(0, 10) && isClosedAsOf({ ...e, status: 'closed' }, asOf)) continue;
      if (venueWordsMatch(tail, e.venue)) ids.add(e.id);
    }
  }
  return ids.size === 1 ? [...ids][0] : null;
}

/**
 * Resolve which catalogued show a source title refers to, for evidence
 * recording (the inverse of findUnmatchedCandidates: MATCHED items carry the
 * "this show has published reviews" signal that evidence-anchored selection
 * needs — the Broad Strokes class, where a roundup exists but openingDate is
 * null so date-driven selection never fires).
 *
 * Conservative by design: returns a single show id, or null when the title
 * matches nothing, matches only closed productions (evidence would misattach
 * to an old run), or matches MORE than one non-closed production (ambiguous —
 * same-title twins; wrong attachment is worse than no evidence).
 */
function resolveMatchedShowId(title, index, opts = {}) {
  const ids = matchedIds(titleCandidates(title), index);
  // BWW caps run only as a fallback: it must never turn an unambiguous match into an ambiguous null.
  if (ids.size === 0 && opts.capsRun) {
    const run = capsTitleRun(title);
    if (run) for (const id of matchedIds([run], index)) ids.add(id);
  }
  if (ids.size === 0) return possessiveLeadShowId(title, index);
  return ids.size === 1 ? [...ids][0] : null;
}

function matchedIds(cands, index) {
  const ids = new Set();
  for (const cand of cands) {
    const n = normalizeTitle(cand);
    if (!n) continue;
    for (const v of titleVariants(n)) {
      const entries = (index.statusByVariant && index.statusByVariant.get(v)) || [];
      for (const e of entries) {
        if (e.id && e.status && e.status !== 'closed') ids.add(e.id);
      }
    }
  }
  return ids;
}

/**
 * Parse opening-night facts from a Playbill roundup article's plain text.
 * The standard Playbill sentence (verified live, Broad Strokes 2026-07-28):
 *   "The production began previews July 14, officially opening July 27 at
 *    the Lucille Lortel Theatre. Performances will continue an additional
 *    three weeks through September 25."
 * Returns { previewsStartDate, openingDate, closingDate } as ISO dates or
 * null per field. Years are resolved against referenceDate (article publish
 * date): the resolved date must fall within [-9 months, +15 months] of it.
 */
const MONTHS = {
  january: 0, february: 1, march: 2, april: 3, may: 4, june: 5, july: 6,
  august: 7, september: 8, october: 9, november: 10, december: 11,
  'jan.': 0, 'feb.': 1, 'mar.': 2, 'apr.': 3, 'aug.': 7, 'sept.': 8, 'oct.': 9, 'nov.': 10, 'dec.': 11,
};
const MONTH_DAY = '((?:January|February|March|April|May|June|July|August|September|October|November|December|Jan\\.|Feb\\.|Mar\\.|Apr\\.|Aug\\.|Sept\\.|Oct\\.|Nov\\.|Dec\\.)\\s+\\d{1,2}(?:,?\\s+\\d{4})?)';

function resolveDate(monthDayStr, referenceDate, opts = {}) {
  // windowMonths [min, max] bounds the resolved date relative to the article
  // date. Per-field direction matters (QA ship-check finding): "began
  // previews" cannot resolve AFTER the article, "through <date>" cannot
  // resolve months BEFORE it — closest-year alone picks the wrong side at
  // year boundaries.
  const [minMonths, maxMonths] = opts.windowMonths || [-9, 15];
  const m = String(monthDayStr || '').match(/^([A-Za-z.]+)\s+(\d{1,2})(?:,?\s+(\d{4}))?$/);
  if (!m) return null;
  const month = MONTHS[m[1].toLowerCase()];
  if (month === undefined) return null;
  const day = parseInt(m[2], 10);
  const ref = referenceDate instanceof Date ? referenceDate : new Date(referenceDate);
  if (!Number.isFinite(ref.getTime())) return null;
  // Reject impossible calendar days ("February 30") instead of letting
  // Date.UTC normalize them into March (Codex ship-check finding).
  const validDay = (y) => {
    const d = new Date(Date.UTC(y, month, day));
    return d.getUTCMonth() === month && d.getUTCDate() === day;
  };
  if (m[3]) {
    const y = parseInt(m[3], 10);
    if (!validDay(y)) return null;
    const d = new Date(Date.UTC(y, month, day));
    const diffMonths = (d - ref) / (30 * 86400000);
    if (diffMonths < minMonths || diffMonths > maxMonths) return null;
    return d.toISOString().split('T')[0];
  }
  // No explicit year: pick the candidate year closest to the reference, then
  // require it inside [-9mo, +15mo] of the article date.
  // Window-filter FIRST, then take the closest survivor — closest-first
  // would resolve "January 5" from a December article forward even when the
  // field's window says the date must lie in the past.
  const candidates = [ref.getUTCFullYear() - 1, ref.getUTCFullYear(), ref.getUTCFullYear() + 1]
    .filter(validDay)
    .map((y) => new Date(Date.UTC(y, month, day)))
    .filter((d) => {
      const diffMonths = (d - ref) / (30 * 86400000);
      return diffMonths >= minMonths && diffMonths <= maxMonths;
    })
    .sort((a, b) => Math.abs(a - ref) - Math.abs(b - ref));
  if (candidates.length === 0) return null;
  return candidates[0].toISOString().split('T')[0];
}

function extractOpeningFactsFromArticle(text, referenceDate) {
  const t = String(text || '').replace(/\s+/g, ' ');
  const facts = { previewsStartDate: null, openingDate: null, closingDate: null };
  // Per-field direction windows (QA ship-check finding): previews began
  // BEFORE the roundup ran; the roundup runs AT opening; the run continues
  // THROUGH a future date. Closest-year alone picks the wrong side of a
  // year boundary for previews/closing.
  // Tense picks the direction: "began previews" is past, "begins previews"
  // is an announcement of a near-future date.
  const prevPast = t.match(new RegExp(`began\\s+previews\\s+(?:on\\s+)?${MONTH_DAY}`, 'i'));
  const prevFuture = !prevPast && t.match(new RegExp(`begins?\\s+previews\\s+(?:on\\s+)?${MONTH_DAY}`, 'i'));
  if (prevPast) facts.previewsStartDate = resolveDate(prevPast[1], referenceDate, { windowMonths: [-15, 0.2] });
  else if (prevFuture) facts.previewsStartDate = resolveDate(prevFuture[1], referenceDate, { windowMonths: [-0.2, 4] });
  const open = t.match(new RegExp(
    `(?:officially\\s+open(?:s|ed|ing)?|open(?:s|ed)\\s+officially|opening\\s+(?:is\\s+set\\s+for|night\\s+(?:is|was)))\\s+(?:on\\s+)?${MONTH_DAY}`, 'i'
  ));
  if (open) {
    facts.openingDate = resolveDate(open[1], referenceDate, { windowMonths: [-2, 2] });
  } else if (referenceDate && /Review\s+Roundup:[^.]{0,120}?\bOpens\s+(?:At|On)\b/i.test(t.slice(0, 500))) {
    // Concert/limited-engagement roundup fallback (Les Misérables: The Arena
    // Concert Spectacular @ Radio City, 2026-07-30): touring concerts publish
    // a "Review Roundup: TITLE Opens At VENUE" headline with no preview/
    // opening-date SENTENCE at all (no formal previews). The roundup's own
    // publish date IS the opening signal — the same assumption the evidence-
    // anchored selector already makes for these items (see review-evidence.js
    // hasFreshEvidence). Gated to the literal "Review Roundup: ... Opens At/On"
    // headline shape (only ever appears in the auto-generated headline, never
    // in review-body prose) so it can't misfire on an aside like "the show
    // opens on Broadway next season". Scoped to the first 500 chars (the
    // article's own headline/opening), not the full `t` blob — the caller
    // (backfill-dates-from-roundups.js) passes up to 8000 chars of stripped
    // page content that includes related-story rails and footer teasers
    // whose "Review Roundup: ... Opens At/On" headlines belong to OTHER
    // shows (ship-check adversarial review finding, 2026-07-30).
    facts.openingDate = String(referenceDate).slice(0, 10);
  }
  const close = t.match(new RegExp(
    `(?:continue|run(?:s|ning)?|performances|(?:now\\s+)?playing)[^.]{0,80}?through\\s+${MONTH_DAY}`, 'i'
  ));
  if (close) facts.closingDate = resolveDate(close[1], referenceDate, { windowMonths: [-1, 15] });
  return facts;
}

/**
 * DTLI show-page slugs → display-ish title. Slugs carry SEO noise tails
 * ("-broadway-theater-review(s)") and WordPress collision suffixes
 * ("giant-2", "death-of-a-salesman-3") that aren't part of the show title.
 * Headline-style slugs ("kelli-ohara-and-rose-byrne-are-a-great-…") pass
 * through untrimmed — titleMatchesIndex handles them via containment, so a
 * headline naming a missing show still surfaces (long real titles like The
 * Curious Incident… must not be dropped here).
 */
function titleFromDtliSlug(slug) {
  const NOISE_TAIL = new Set(['review', 'reviews', 'broadway', 'theater', 'theatre', 'off']);
  const words = String(slug || '').toLowerCase().split('-').filter(Boolean);
  while (words.length > 1 && NOISE_TAIL.has(words[words.length - 1])) words.pop();
  // WordPress slug-collision suffix: a trailing single digit 2-9 that isn't
  // part of a real title ("giant-2", "death-of-a-salesman-3"). Multi-digit
  // trailing numbers are real title words ("The Fear of 13" — live FP 2026-07).
  if (words.length > 1 && /^[2-9]$/.test(words[words.length - 1])) words.pop();
  return words.length ? words.join(' ') : null;
}

/**
 * Expand a normalized title into match variants. Applied to BOTH sides
 * (catalogue index and source-derived candidate) so the noise each side
 * carries cancels out. Live FP classes each rule covers (2026-07-21 run):
 *   - trailing "the musical"  ("Beetlejuice the Musical" ≡ "Beetlejuice")
 *   - trailing market qualifier ("Inter Alia West End" — WET post titles
 *     sometimes append the market; slugs append it near-always)
 *   - trailing 4-digit year   (slug variants like "inter-alia-west-end-2026")
 * Rules apply iteratively so stacked tails ("x west end 2026") fully strip.
 */
function titleVariants(normalized) {
  const out = new Set();
  let cur = normalized;
  for (let i = 0; i < 4 && cur; i++) {
    out.add(cur);
    const next = cur
      .replace(/\s+(the\s+)?musical$/, '')
      .replace(/\s+\d{4}$/, '')
      .replace(/\s+(west end|broadway|off broadway|off west end)$/, '')
      .trim();
    if (next === cur) break;
    cur = next;
  }
  return out;
}

const NYC_CATEGORIES = new Set(['broadway', 'off-broadway']);
const WE_CATEGORIES = new Set(['west-end', 'off-west-end']);

/**
 * Index show titles under their normalized variants, optionally scoped to a
 * market ('we' | 'nyc'). Scoping matters: shows.json keeps SEPARATE entries
 * per market, so a WET roundup for a title catalogued only on Broadway means
 * the West End production IS missing — a global index would swallow it
 * (reviewer finding, 2026-07-21). Shows with no category land in every
 * market's index (conservative: unknown-market entries suppress candidates).
 * Titles also index their pre-" - " head ("Mother Courage and Her Children -
 * Globe" carries a venue tail after " - " — live FP class).
 *
 * Returns { exact: Set<variant>, containment: string[], statusByVariant:
 * Map<variant, Array<{status, closingDate}>> } — containment holds
 * multi-word (≥2 words, ≥8 chars) base titles for substring matching of
 * headline-style items; statusByVariant carries per-show status/closingDate
 * so callers can distinguish "title matches a LIVE show" (real match) from
 * "title matches only CLOSED productions" (a same-title revival, still a
 * missing-show candidate — see titleMatchesIndex's allowClosedRevival).
 */
const INDEX_MARKETS = new Set(['nyc', 'we', 'tour', 'regional']);

function buildShowTitleIndex(shows, market = null) {
  // An unknown key used to fall through every scope check and index all
  // categories ('west-end' in health-check, BRO-4689); refuse it instead.
  if (market && !INDEX_MARKETS.has(market)) throw new Error(`buildShowTitleIndex: unknown market "${market}" (use ${[...INDEX_MARKETS].join('/')})`);
  const exact = new Set();
  const containment = new Set();
  const statusByVariant = new Map();
  const shortHeads = new Map(); // one-word ":" heads, usable only with venue proof (venueTailShowId)
  for (const s of shows) {
    if (market) {
      const cat = s.category || null;
      if (cat && market === 'we' && !WE_CATEGORIES.has(cat)) continue;
      if (cat && market === 'nyc' && !NYC_CATEGORIES.has(cat)) continue;
      if (cat && market === 'tour' && cat !== 'tour') continue;
      if (cat && market === 'regional' && cat !== 'regional') continue;
    }
    const raws = [s.title, s.slug ? s.slug.replace(/-/g, ' ') : null];
    if (s.title && s.title.includes(' - ')) raws.push(s.title.split(' - ')[0]);
    // Pre-":" head too: BWW roundup headlines drop subtitles ("OUR SINATRA"
    // for "Our Sinatra: A Musical Celebration"). Without it the roundup
    // never resolved to the show, so no evidence was recorded and the
    // opened show was reported as a missing-show candidate (2026-09-27).
    // Guarded to multi-word heads (>=2 words, >=6 chars): a one-word or junk
    // head ("2" from "2:22", "dolly") would suppress an unrelated new show.
    if (s.title && s.title.includes(':')) {
      const head = normalizeTitle(s.title.split(':')[0]);
      if (head && head.includes(' ') && head.length >= 6) raws.push(s.title.split(':')[0]);
      else if (head && head.length >= 4) {
        // "PENELOPE at Classic Stage Company" for "Penelope: An Epic New Musical" (BRO-9668).
        if (!shortHeads.has(head)) shortHeads.set(head, []);
        shortHeads.get(head).push({ id: s.id || s.slug || null, status: s.status || null, closingDate: s.closingDate || null, openingDate: s.openingDate || null, full: true, venue: s.venue ? normalizeTitle(s.venue) : null });
      }
    }
    // Pre-dash subtitle head ("ANON – a tempest at our kitchen table" is
    // headlined "Anne Washburn's ANON" by BWW; BRO-4689). Same guard idea as
    // the ":" head, plus an all-caps single word (>=4 letters) because BWW
    // sets such titles in capitals; a bare lowercase one-word head stays out.
    if (s.title && /\s[\u2013\u2014]\s/.test(s.title)) {
      const rawHead = s.title.split(/\s[\u2013\u2014]\s/)[0].trim();
      const head = normalizeTitle(rawHead);
      // NYC only: BWW sets titles in capitals; a caps WE entry ('STORIES') would hide an unrelated 'Stories'.
      const capsWord = /^[A-Z0-9]{4,}$/.test(rawHead) && NYC_CATEGORIES.has(s.category);
      if (head && ((head.includes(' ') && head.length >= 6) || capsWord)) raws.push(rawHead);
    }
    // Mirror extractShowTitleFromBwwRoundup's market-tail split: a catalog
    // title that itself ends "on Broadway"/"Off-Broadway" ("10 Things I Hate
    // About You on Broadway") must still match its truncated roundup title.
    if (s.title && /\s+(?:on\s+Broadway|Off-Broadway)$/i.test(s.title)) {
      raws.push(s.title.replace(/\s+(?:on\s+Broadway|Off-Broadway)$/i, ''));
    }
    // akaTitles: the press/billing title differs from the catalogue title
    // ("860" for "Billy Crystal 860"); the show read as missing for days
    // although its akaTitles already said so (BRO-4689).
    // Guarded like the ":" head: multi-word, or a number title ("860"); a
    // one-word alias ("Company") would hide an unrelated new show.
    for (const a of aliasNorms(s)) if ((a.includes(' ') && a.length >= 6) || /^\d{2,}$/.test(a)) raws.push(a);
    for (const raw of raws) {
      if (!raw) continue;
      const n = normalizeTitle(raw);
      if (!n) continue;
      for (const v of titleVariants(n)) {
        exact.add(v);
        if (!statusByVariant.has(v)) statusByVariant.set(v, []);
        statusByVariant.get(v).push({ id: s.id || s.slug || null, status: s.status || null, closingDate: s.closingDate || null, openingDate: s.openingDate || null, full: v === n, venue: s.venue ? normalizeTitle(s.venue) : null });
      }
      if (n.includes(' ') && n.length >= 8) containment.add(n);
    }
  }
  return { exact, containment: [...containment], statusByVariant, shortHeads };
}

const HEADLINE_WORD_THRESHOLD = 6;

/**
 * BRO-9707: "closed" judged on the day the roundup was published (asOf), not today. A roundup of a run that has
 * ended since still names the catalogued show, not an uncatalogued revival: THE GOOD THIEF and KILGALLEN read
 * as missing again once they closed, and SAFE HOUSE closed 2 days after its opening. No asOf, openingDate or closingDate: status decides. A closed run that opened more than
 * 3 days after the roundup is not the reviewed one either.
 */
const DAY_MS = 86400000;
/** YYYY-MM-DD of asOf (shifted by days), or null when asOf is absent/unparseable. */
function asOfDay(asOf, days = 0) {
  // The publisher's own calendar day: an evening timestamp with an offset must not roll into the next UTC day.
  const day = /^\d{4}-\d{2}-\d{2}/.exec(String(asOf || ''));
  const ts = Date.parse(day ? day[0] : asOf);
  return Number.isFinite(ts) ? new Date(ts + days * DAY_MS).toISOString().slice(0, 10) : null;
}
function isClosedAsOf(e, asOf) {
  if (e.status !== 'closed') return false;
  const day = asOfDay(asOf);
  if (!day || !e.closingDate || !e.openingDate) return true;
  return e.closingDate < day || e.openingDate > asOfDay(asOf, 3);
}

/**
 * opts.capsRun: BWW headline; also try its single caps title run (capsTitleRun, BRO-9707).
 *
 * opts.asOf: the item's publication date; a run that closed after it still counts as live (isClosedAsOf).
 *
 * opts.allowClosedRevival: when true, a title that matches ONLY closed
 * productions under every matching variant does NOT count as a match — it
 * surfaces as a missing-show candidate (a same-title revival, e.g. a 2026
 * Gin Game roundup when the catalogue's only Gin Game entries are 1977/1997/
 * 2015, all closed). A title matching at least one open/upcoming show under
 * any variant is always a genuine match. Off by default: WET/DTLI page
 * lastmod timestamps can touch old show pages for reasons unrelated to a new
 * production, so only sources confirmed roundup-shaped (BWW) opt in.
 */
function titleMatchesIndex(title, index, opts = {}) {
  // Possessive lead-ins ("Cat Cohen's Broad Strokes" for "Cat Cohen: Broad
  // Strokes") only differ by an 's — try the stripped variant too, so a
  // Playbill-style headline can't false-positive as a missing show.
  return titleCandidates(title, opts).some((c) => titleMatchesIndexSingle(c, index, opts)) ||
    possessiveLeadShowId(title, index, opts.asOf) !== null;
}

function titleMatchesIndexSingle(title, index, opts = {}) {
  const { allowClosedRevival = false, asOf } = opts;
  const n = normalizeTitle(title);
  if (!n) return true; // unparseable → never a candidate
  for (const v of titleVariants(n)) {
    if (!index.exact.has(v)) continue;
    if (!allowClosedRevival) return true;
    const entries = (index.statusByVariant && index.statusByVariant.get(v)) || [];
    const allClosed = entries.length > 0 && entries.every((e) => isClosedAsOf(e, asOf));
    if (!allClosed) return true; // a live/upcoming show under this title — genuine match
    // Every catalogued production under this variant has closed — keep
    // checking other variants before concluding it's a revival candidate.
  }
  // Headline-style items (DTLI slugs that are review headlines, not titles)
  // can't match exactly — but a headline NAMING a catalogued show should not
  // surface ("kelli ohara and rose byrne … in fallen angels" when Fallen
  // Angels is catalogued). Containment only for long items so short real
  // titles can't be swallowed by a longer catalogued title.
  if (n.split(' ').length > HEADLINE_WORD_THRESHOLD) {
    const padded = ` ${n} `;
    for (const t of index.containment) {
      if (!padded.includes(` ${t} `)) continue;
      if (!allowClosedRevival) return true;
      // Same all-closed rule as the exact path above — otherwise a long
      // headline ("What Did Critics Think Of THE GIN GAME Revival?") would
      // suppress the very revival this option exists to surface.
      const entries = (index.statusByVariant && index.statusByVariant.get(t)) || [];
      const allClosed = entries.length > 0 && entries.every((e) => isClosedAsOf(e, asOf));
      if (!allClosed) return true;
    }
  }
  return false;
}

/**
 * items: [{ title, source, url, date }] → subset whose title matches no show.
 * opts forwards to titleMatchesIndex (see allowClosedRevival there).
 */
function findUnmatchedCandidates(items, index, opts = {}) {
  return items.filter((it) => it && it.title && !titleMatchesIndex(it.title, index, opts));
}

// An already stored roundup URL identifies the production even when its
// headline is too editorial to match the catalogue title. Ambiguous URLs and
// closed shows cannot safely attach current review evidence (callers that only
// ask "is it catalogued" pass asOf, the roundup date).
function resolveBwwRoundupUrlShowId(item, shows, asOf) {
  if (!item || item.source !== 'bww-roundup' || !item.url) return null;
  const matches = shows.filter(s => s.id && s.status && !isClosedAsOf(s, asOf) && s.bwwRoundupUrl === item.url);
  return matches.length === 1 ? matches[0].id : null;
}

/**
 * BWW roundups are all filed as market 'nyc', but BWW also reviews West End
 * transfers and North American tour launches (Hay Fever at Wyndham's, Jersey
 * Boys tour). Those are catalogued under west-end / off-west-end / tour, which
 * the NYC-scoped index excludes, so the roundup read as a missing show while
 * the show was already live. A bww-roundup that matches a non-closed show in
 * the WE or tour index is catalogued.
 */
function bwwRoundupCataloguedElsewhere(title, shows, roundupDate) {
  // A same-title WE/tour run must not hide a genuinely missing Broadway
  // transfer (Paddington, Oh Mary!, Hadestown all run in both). A roundup only
  // proves the non-NYC show when it was published right after that show's
  // opening, so require the roundup date within [-3, +21] days of openingDate.
  const ts = Date.parse(roundupDate);
  if (!Number.isFinite(ts)) return false;
  const DAY = 86400000;
  const near = shows.filter((s) => {
    if (isClosedAsOf(s, roundupDate) || !s.openingDate) return false;
    // 'regional': BWW files RSC/regional openings as nyc too (All-Male AS YOU LIKE IT, BRO-4689).
    if (s.category !== 'tour' && s.category !== 'regional' && !WE_CATEGORIES.has(s.category)) return false;
    const d = ts - Date.parse(s.openingDate);
    return d >= -3 * DAY && d <= 21 * DAY;
  });
  if (near.length === 0) return false;
  return titleMatchesIndex(title, buildShowTitleIndex(near), { allowClosedRevival: true, capsRun: true, asOf: roundupDate });
}

function candidateKey(c) {
  return `${c.source}:${normalizeTitle(c.title)}`;
}

/**
 * ONE definition of "this discovery candidate is not catalogued" (BRO-9707).
 * The audit (candidate list) and the health-check row ("reviewed shows missing
 * from shows.json") each carried their own copy of this decision chain, and
 * every fix (BRO-8149, BRO-9134, BRO-9668) patched one copy, so the row kept
 * disagreeing with the audit. Both now call this; do not inline matcher calls
 * in either (reverse-discovery-single-predicate.test.mjs enforces it).
 *
 * ctx: { shows, nycIndex, weIndex, ukShows, isSameProduction }
 * opts.rowOnly: extra health-row-only proof (venue-tail match) too loose to suppress the audit itself.
 */
function isCandidateStillMissing(c, ctx, opts = {}) {
  if (!c || !c.title) return false; // untitled items were never candidates (findUnmatchedCandidates filtered them)
  const { shows, nycIndex, weIndex, ukShows, isSameProduction } = ctx;
  if (c.market === 'uk-regional') return !ukShows.some((s) => isSameProduction(c, s));
  if (c.market && c.market !== 'west-end' && c.market !== 'nyc') return false; // missing market = nyc (legacy report rows)
  const index = c.market === 'west-end' ? weIndex : nycIndex;
  const bww = c.source === 'bww-roundup' && c.market !== 'west-end';
  if (c.source === 'bww-roundup' && resolveBwwRoundupUrlShowId(c, shows, c.date)) return false;
  if ([c.title, c.alsoAs].some((t) => t && titleMatchesIndex(t, index, bww ? { allowClosedRevival: true, capsRun: true, asOf: c.date } : { asOf: c.date }))) return false;
  // BWW files West End / tour roundups as 'nyc' (see bwwRoundupCataloguedElsewhere).
  if (c.source === 'bww-roundup' && bwwRoundupCataloguedElsewhere(c.title, shows, c.date)) return false;
  if (opts.rowOnly) {
    // BRO-8149: "SHOW at Venue" roundup titles, proven by the catalogued venue.
    if (c.source === 'bww-roundup' && venueTailShowId(c.title, index, c.date)) return false;
  }
  return true;
}

module.exports = {
  isCandidateStillMissing,
  decodeEntities: decodeDiscoveryText,
  extractShowTitleFromWetRoundup,
  extractGuardianReview,
  parseGuardianReviewsRss,
  guardianReadable,
  guardianReaderBlind,
  extractShowTitleFromBwwRoundup,
  extractShowTitleFromPlaybillRoundup,
  isPlaybillNonNycRoundup,
  titleCandidates,
  capsTitleRun,
  resolveMatchedShowId,
  venueTailShowId,
  extractOpeningFactsFromArticle,
  resolveDate,
  isBwwNonStageTieIn,
  isBwwNonNycRoundup,
  titleFromDtliSlug,
  extractOpeningsFromNytheaterPost,
  nytheaterOpeningsTagSignature,
  isNytheaterOutOfTown,
  titleVariants,
  buildShowTitleIndex,
  titleMatchesIndex,
  findUnmatchedCandidates,
  resolveBwwRoundupUrlShowId,
  bwwRoundupCataloguedElsewhere,
  candidateKey,
};
