'use strict';

/**
 * Pure extraction logic for turning aggregator (Playbill Verdict + BWW
 * Review-Roundup) unmatched-article audit entries into OB-discovery
 * candidates.
 *
 * This module does NO IO — the driver (scripts/extract-aggregator-candidates.js)
 * fetches article HTML via scripts/lib/scraper.js and feeds it here. Keeping
 * the logic pure makes it fixture-testable (CLAUDE.md §15 / the
 * test-extraction pattern) — the test passes captured BWW/PV HTML and asserts
 * the classification, with zero network.
 *
 * The shape that comes OUT (an "accept") is a staging-candidate object
 * compatible with venue-listing-discover.js#writeStagingCandidates — so the
 * promoter (promote-ob-venue-candidates.js) reads ONE staging file and never
 * learns aggregator-specific shapes. See plan-review 2026-05-28.
 *
 * Design notes (from the 6-reviewer plan review):
 *  - Bot-shell detection is THREE independent signals (size + h1 + date),
 *    because fetchPage() returns HTTP 200 with a Cloudflare/Bright-Data
 *    interstitial shell when blocked, and a greedy venue regex would mint
 *    garbage {title,venue,date} triples out of footer text. (pre-mortem P0)
 *  - BWW slugs use `-On-Broadway` / `-Off-Broadway` PLACEHOLDER tails where a
 *    venue would otherwise be. Those are NOT venues and NOT typos — the venue
 *    must come from the article body. (structure-review P0)
 *  - Typo detection is Levenshtein 1..3 on the NORMALIZED title (apostrophes
 *    and punctuation stripped first) so "Dad Don't Read This" vs slug
 *    "Dad Dont Read This" is a MATCH (0 edits), while "Autopbiography" vs
 *    "Autobiography" is a TYPO (1 edit). (pre-mortem secondary)
 */

const { JSDOM } = require('jsdom');
const { stripPvHead } = require('./show-matching');
// Shared JSON-LD reader: handles @graph, which every hand-rolled
// `Array.isArray(x) ? x : [x]` in this repo used to miss (see jsonld.js).
const { jsonLdItems } = require('./jsonld');
const { slugify, levenshteinDistance, venuesMatch } = require('./deduplication');
const { normalizeTitle } = require('./title-match');
const { houseOfRoom } = require('./uk-house-rooms');
const { normalizeOutlet, isRegisteredOutlet, resolveOutletFromUrl } = require('./review-normalization');

// Aggregator-infrastructure URLs that land in the unmatched audit but are not
// shows (site nav, legal, feeds). Matched against the article slug.
const INFRASTRUCTURE_SLUG_RE = new RegExp(
  '(?:^|[-/])(?:' +
  'site-?map|privacy-?policy|terms-of-(?:use|service)|cookie-policy|' +
  'rss-?feeds?|upcoming-cast-recordings|cast-recordings|advertise|' +
  'contact-us|about-us|newsletter|subscribe|sign-?up|sweepstakes' +
  ')(?:[-/]|$)',
  'i'
);

// Words that terminate a venue name in a headline ("... at St. Luke's Theatre").
const VENUE_TYPE_WORD =
  'Theatres?|Theaters?|Halls?|Houses?|Centers?|Centres?|Warehouses?|' +
  'Playhouses?|Stages?|Studios?|Clubs?|Auditoriums?|Workshops?|Rooms?|' +
  'Factory|Armory|Public|Rep';

// "at <Venue>" — used to split a BWW/PV headline into show title + venue.
// Two venue shapes: a LEADING type word + number/qualifier ("Theatre 71",
// "Stage 42", "Theatre Row") OR a trailing type word ("St. Luke's Theatre",
// "6th Floor Theater"). The trailing-type capture is TEMPERED — it can't span
// the word "at" — so "Dinner at Eight at the Todd Haimes Theatre" matches only
// "the Todd Haimes Theatre" (not "Eight at the Todd Haimes Theatre"), and the
// caller takes the LAST match so the title keeps its internal "at". Global so
// the caller can iterate matches. (ship-check P1)
const HEADLINE_VENUE_RE = new RegExp(
  '\\bat\\s+(?:the\\s+)?' +
  '(' +
    '(?:Theatres?|Theaters?|Stages?)\\s+(?:\\d+|Row|East|West)' +        // "Theatre 71", "Stage 42"
    '|' +
    '[A-Z0-9](?:(?!\\bat\\b)[\\w\'.&\\- ])*?(?:' + VENUE_TYPE_WORD + ')' + // "St. Luke's Theatre"
  ')(?=[\\s,.;:—–-]|$)',
  'ig'
);

/** Find the venue in `text`. For a headline, pass preferLast=true so the
 *  title (which may itself contain "at") keeps everything before the venue
 *  clause. Returns { venue, index } or null. */
function findVenueMatch(text, preferLast) {
  const re = new RegExp(HEADLINE_VENUE_RE.source, 'ig');
  let m, chosen = null;
  while ((m = re.exec(text)) !== null) {
    if (!chosen || preferLast) chosen = { venue: cleanVenue(m[1]), index: m.index };
    if (!preferLast) break;
  }
  // A headline can name the house by initialism instead of a theater word
  // ("... Opens at the RSC, Starring Jonathan Groff"), which HEADLINE_VENUE_RE
  // cannot see. Headline only (preferLast): a bare "RSC" in lede prose is too
  // loose to trust, and the uk-regional-venues allowlist deliberately omits it.
  if (!chosen && preferLast) {
    const am = /\bat\s+(?:the\s+)?RSC\b/i.exec(text);
    if (am) chosen = { venue: 'Royal Shakespeare Theatre', index: am.index };
  }
  return chosen;
}

// BWW placeholder tails: the slug names no theater, just the market.
const BWW_PLACEHOLDER_TAIL_RE =
  /-(?:opens-)?(?:on|off)-broadway(?:-\d{0,8})?$|-broadway-?\d{0,8}$|-in-nyc(?:-\d{0,8})?$/i;

function isInfrastructureSlug(slug) {
  return INFRASTRUCTURE_SLUG_RE.test(String(slug || ''));
}

/**
 * THREE-signal bot-shell / block-page detector. Returns true (== "this is not
 * a real article, reject it") if ANY signal is missing. fetchPage() returns
 * 200 with a stripped interstitial when Bright Data / Cloudflare blocks it;
 * trusting such a page is how garbage candidates reach shows.json.
 */
function isBotShell(html) {
  if (!html || html.length < 5000) return true;
  let doc;
  try {
    doc = new JSDOM(html).window.document;
  } catch {
    return true;
  }
  const h1 = doc.querySelector('h1');
  if (!h1 || !h1.textContent.trim()) return true;
  // Date signal: <meta article:published_time> OR any JSON-LD datePublished.
  const meta = doc.querySelector('meta[property="article:published_time"]');
  if (meta && meta.getAttribute('content')) return false;
  if (extractDateFromJsonLd(doc)) return false;
  return true; // no date anywhere → treat as shell
}

/** Properly title-case a SHOUTY BWW show name without breaking apostrophes:
 *  "DAD DON'T READ THIS" → "Dad Don't Read This" (not "Don'T"). */
function titleCaseShout(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/(^|\s)([a-z])/g, (_, pre, c) => pre + c.toUpperCase())
    .trim();
}

/** Strip BWW head/tail and return the show-title portion of a roundup slug,
 *  plus whether the slug used a market placeholder instead of a venue. */
function parseBwwSlugTitle(rawSlug) {
  let s = String(rawSlug || '')
    .replace(/^https?:\/\/[^/]+/, '')
    .replace(/^\/?article\//, '')
    .replace(/^Review-Roundup-/i, '')
    // Colon-less editorializing lead-ins some regional roundups use in place
    // of "Review-Roundup-" (task #722, "Critics-Sound-Off-On-La-Jollas-3-
    // SUMMERS-OF-LINCOLN"). Must mirror the headline strip in
    // extractArticleFields — otherwise the slug-derived reference title and
    // the body-extracted title diverge enough to trip classifyTitleDelta's
    // mismatch guard on a real, correctly-parsed show.
    .replace(/^(?:The-)?Critics-(?:Sound-Off-On|React-To|Weigh-In-On|Are-Talking-About|Rave-About)-/i, '')
    .replace(/^The-Reviews-Are-In-For-/i, '')
    // Same class: a leading feeder-city possessive ("La-Jollas-SHOW"). Only
    // known regional feeder cities strip — never touches an unrelated title
    // that happens to start with a capitalized word.
    .replace(REGIONAL_CITY_SLUG_LEAD_RE, '');
  const placeholder = BWW_PLACEHOLDER_TAIL_RE.test(s);
  // Drop trailing date, then drop a venue/placeholder tail to isolate title.
  s = s.replace(/-\d{8}$/, '');
  s = s.replace(BWW_PLACEHOLDER_TAIL_RE, '');
  // Strip the venue tail at the LAST "-(opens-)?at-" — NOT the first. A title
  // that itself contains "at" ("DINNER-AT-EIGHT-At-St-Lukes-Theatre") must keep
  // its internal "at"; the venue is always the final "at <theater>" clause.
  // (ship-check: greedy-from-first-at truncated "Dinner at Eight" → "Dinner",
  // which then false-rejected the candidate as title-mismatch.)
  const atRe = /-(?:opens-)?at-/ig;
  let lastAt = -1, am;
  while ((am = atRe.exec(s)) !== null) lastAt = am.index;
  if (lastAt >= 0) s = s.slice(0, lastAt);
  const title = titleCaseShout(s.replace(/-/g, ' '));
  return { title, placeholder };
}

function extractDateFromJsonLd(doc) {
  for (const script of doc.querySelectorAll('script[type="application/ld+json"]')) {
    let parsed;
    try { parsed = JSON.parse(script.textContent); } catch { continue; }
    const items = jsonLdItems(parsed);
    const dates = [];
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      if (item.datePublished) dates.push(item.datePublished);
      if (item.dateCreated) dates.push(item.dateCreated);
      // BWW LiveBlogPosting: per-critic dates under liveBlogUpdate[].
      const updates = item.liveBlogUpdate || item.liveBlogUpdates || [];
      for (const u of Array.isArray(updates) ? updates : []) {
        if (u && u.datePublished) dates.push(u.datePublished);
      }
    }
    if (dates.length) {
      // Earliest = the article's first publish moment (≈ opening coverage).
      dates.sort();
      return dates[0];
    }
  }
  return null;
}

function extractHeadline(doc) {
  // Prefer JSON-LD headline (clean, no site-name suffix), then h1, then <title>.
  for (const script of doc.querySelectorAll('script[type="application/ld+json"]')) {
    let parsed;
    try { parsed = JSON.parse(script.textContent); } catch { continue; }
    const items = jsonLdItems(parsed);
    for (const item of items) {
      if (item && typeof item.headline === 'string' && item.headline.trim()) {
        return item.headline.trim();
      }
    }
  }
  const h1 = doc.querySelector('h1');
  if (h1 && h1.textContent.trim()) return h1.textContent.trim();
  const title = doc.querySelector('title');
  return title ? title.textContent.trim() : '';
}

/**
 * Strip Playbill's interrogative Verdict lead-in from a BODY headline, using
 * the SAME pattern list cleanSlugTitle() applies to the slug
 * (show-matching.js PV_HEAD_PATTERNS).
 *
 * Why this must mirror: for a Playbill Verdict article the slug IS the
 * slugified headline, so the reference title (slug-derived) and the body
 * title can never legitimately diverge. They diverged only because the slug
 * side stripped "Reviews: What Did Critics Think of ..." and this side did
 * not, which tripped classifyTitleDelta's mismatch guard on a real, correctly
 * parsed show (Rhinoceros at A.R.T., 2026-08-24).
 *
 * The headline is tokenised into the exact tokens the slug is built from, so
 * the surviving slug suffix maps back to a precise character offset in the
 * original headline - no word-count guessing, and original casing and
 * punctuation are preserved.
 */
function stripPvHeadFromHeadline(headline) {
  const raw = String(headline || '');
  const tokens = [];
  const re = /[a-z0-9]+/g;
  const lower = raw.toLowerCase();
  let m;
  while ((m = re.exec(lower)) !== null) tokens.push({ text: m[0], start: m.index });
  if (!tokens.length) return raw;

  const slug = tokens.map(t => t.text).join('-');
  const stripped = stripPvHead(slug);
  // No pattern fired, or stripping consumed the whole title - keep the
  // original. A title we cannot shorten safely is recoverable; a mangled one
  // is not (same principle as cleanCandidateTitle's isAllEditorial guard).
  if (stripped === slug || !stripped) return raw;
  if (!slug.endsWith(stripped)) return raw;

  const removed = slug.slice(0, slug.length - stripped.length);
  const removedTokens = removed.split('-').filter(Boolean).length;
  if (removedTokens >= tokens.length) return raw;
  return raw.slice(tokens[removedTokens].start).trim();
}

/**
 * Pull {title, venue, date} out of an article's HTML. Returns nulls for any
 * field that couldn't be extracted — the caller decides accept vs reject.
 * Title/venue both come from the headline ("Review Roundup: SHOW at VENUE");
 * venue falls back to first-paragraph prose if the headline names no theater.
 */
function extractArticleFields(html) {
  let doc;
  try { doc = new JSDOM(html).window.document; } catch { return { title: null, venue: null, date: null }; }

  let headline = extractHeadline(doc);
  // Drop the "Review Roundup:" / "Reviews:" lead-in.
  headline = headline.replace(/^\s*(?:review\s+roundup|reviews?|first\s+look)\s*:\s*/i, '');
  // Drop colon-less editorializing lead-ins some regional roundups use
  // instead ("Critics Sound Off On X", not "Review Roundup: X") — task #722,
  // "3 Summers of Lincoln". Without this the whole lead-in phrase becomes
  // part of the extracted title.
  headline = headline.replace(
    /^\s*(?:the\s+)?critics\s+(?:sound\s+off\s+on|react\s+to|weigh\s+in\s+on|are\s+talking\s+about|rave\s+about)\s+/i,
    ''
  ).replace(/^\s*the\s+reviews\s+are\s+in\s+for\s+/i, '');
  // Playbill's own house style is an interrogative lead-in ("What Did
  // Critics Think of X?"). Mirrors cleanSlugTitle's slug-side strip -
  // see stripPvHeadFromHeadline.
  headline = stripPvHeadFromHeadline(headline).replace(/\?\s*$/, '').trim();

  const date = extractMetaDate(doc) || extractDateFromJsonLd(doc);

  // Venue: from the headline "… at VENUE" (last such clause), else the lede.
  const hv = findVenueMatch(headline, /* preferLast */ true);
  let venue;
  let title;
  if (hv) {
    venue = hv.venue;
    // Title is everything before the venue clause — keeps an internal "at"
    // (e.g. "Dinner at Eight"). Strip the trailing verb ("Opens"/"Arrives") +
    // any "the" that introduced the venue.
    title = headline.slice(0, hv.index)
      .replace(/\s+(?:opens?|arrives?|returns?|begins?|premieres?|comes\s+to|now\s+playing)\s*$/i, '')
      .replace(/[,—–\-:\s]+$/, '')
      .trim();
  } else {
    venue = extractVenueFromBody(doc);
    title = extractTitleFromHeadline(headline);
    // Regional roundups sometimes front-load the venue's city as a
    // possessive instead of an "at VENUE" clause ("La Jolla's 3 SUMMERS OF
    // LINCOLN" — task #722), which the boundary regex above doesn't strip
    // since it isn't a verb/dash/comma. Only strip it when the independently
    // -extracted venue confirms the leading word is a known feeder city, not
    // part of the show title itself (e.g. never touches "Chicago The Musical").
    if (venue && title) {
      const city = feederVenueCity(venue);
      const cityName = city ? city.split(',')[0].trim() : null;
      if (cityName) {
        const leadRe = new RegExp(`^${cityName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:'s|\u2019s)\\s+`, 'i');
        if (leadRe.test(title)) title = title.replace(leadRe, '').trim();
      }
    }
  }

  if (title) title = titleCaseIfShout(title);
  return {
    title: title || null,
    venue: venue || null,
    date: date || null,
  };
}

// BWW emits JSON-LD with unescaped inner double quotes inside headline/
// articleBody strings (e.g. show titles wrapped in quotes) — a plain
// JSON.parse throws on these. Deliberate copy of gather-reviews.js's
// sanitizeBwwJsonLd (not require()'d — that file is a top-level CLI script,
// not a lib module, and pulling its full dependency chain into a candidate-
// classification lib for one pure string helper isn't worth the coupling).
// Walks char-by-char tracking string state; inside a string, escapes any `"`
// whose next non-whitespace char is NOT a JSON structural token.
function sanitizeBwwJsonLd(s) {
  const out = [];
  let inString = false;
  let escaped = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (!inString) {
      out.push(c);
      if (c === '"') inString = true;
      continue;
    }
    if (escaped) { out.push(c); escaped = false; continue; }
    if (c === '\\') { out.push(c); escaped = true; continue; }
    if (c === '"') {
      let j = i + 1;
      while (j < s.length && /\s/.test(s[j])) j++;
      const next = s[j];
      if (next === ',' || next === '}' || next === ']' || next === ':') {
        out.push(c);
        inString = false;
      } else {
        out.push('\\"');
      }
      continue;
    }
    out.push(c);
  }
  return out.join('');
}

/** Outlet name for one JSON-LD BlogPosting entry — mirrors
 *  gather-reviews.js#extractBWWRoundupReviews Method 1 (the real BWW
 *  review-ingestion parser), simplified to just name the outlet rather than
 *  build a full review record. Third-party JSON-LD is uncontrolled input —
 *  every field is type-checked (a number/object where a string is expected
 *  must never throw and crash the whole daily batch). */
function outletNameFromBlogPosting(posting) {
  if (posting.author) {
    const authorEntry = Array.isArray(posting.author) ? posting.author[0] : posting.author;
    const authorName = authorEntry && typeof authorEntry.name === 'string' ? authorEntry.name : null;
    if (!authorName) return null;
    if (authorName.includes(' - ')) return authorName.split(' - ')[0].trim();
    if (authorName.includes(', ')) {
      const idx = authorName.indexOf(', ');
      const part0 = authorName.slice(0, idx).trim();
      const part1 = authorName.slice(idx + 2).trim();
      if (isRegisteredOutlet(part1)) return part1;
      if (isRegisteredOutlet(part0)) return part0;
      return authorName;
    }
    if (authorName.includes(': ')) {
      const idx = authorName.lastIndexOf(': ');
      const part0 = authorName.slice(0, idx).trim();
      const part1 = authorName.slice(idx + 2).trim();
      if (isRegisteredOutlet(part0)) return part0;
      if (isRegisteredOutlet(part1)) return part1;
      return authorName;
    }
    return authorName;
  }
  if (typeof posting.headline === 'string' && posting.headline.includes(' - ')) {
    const outlet = posting.headline.split(' - ')[0].trim();
    // Real outlet names are 1-5 words; 6+ = headline fragment, not an outlet.
    return outlet.split(/\s+/).length > 5 ? null : outlet;
  }
  return null;
}

/**
 * Count DISTINCT registered review outlets a roundup/verdict article names —
 * the real signal behind BRO-125's 3+ distinct-review promotion threshold
 * (owner rule 2026-07-30), replacing the old "a roundup article exists at
 * all" proxy (decideRegionalPromotion in promote-ob-venue-candidates.js
 * used to stop at "source is bww-roundup/playbill-verdict", with no check
 * on how many critics the article actually named).
 *
 * Two extraction paths, BOTH always run and merged (a Set, so double-
 * counting the same outlet across paths is impossible) — deliberately not
 * "try path 1, fall back to path 2 only if it found nothing": a roundup
 * whose JSON-LD partially resolves (2 of 4 real critics recognized) must
 * not silently discard whatever the link scan could recover for the other
 * 2, which an ids.size===0 gate would do.
 *  1. BWW Review Roundup JSON-LD: LiveBlogPosting.liveBlogUpdate[] (or a
 *     standalone BlogPosting) — one entry per critic. Same JSON-LD shape
 *     gather-reviews.js#extractBWWRoundupReviews parses for the real
 *     review-ingestion pipeline (including its sanitizeBwwJsonLd retry for
 *     BWW's unescaped-inner-quote headlines); only registered outlets count
 *     (an unknown or typo'd name never inflates the count).
 *  2. Every outbound <a href> in the article body, resolved via
 *     resolveOutletFromUrl — the same domain-resolution
 *     scrape-playbill-verdict.js#extractReviewLinksFromArticle uses for the
 *     real ingestion pipeline (the primary source for Playbill Verdict,
 *     whose JSON-LD is a plain NewsArticle with no per-critic structure).
 *     Non-outlet domains (ticketing, social, Playbill's own site) resolve to
 *     null and are dropped automatically — no blocklist duplicated here.
 *
 * Pure given html; returns 0 (never throws) on unparseable input or
 * malformed/uncontrolled JSON-LD field shapes.
 */
// The aggregator's OWN domains, per source — resolveOutletFromUrl resolves
// both playbill.com and broadwayworld.com to real registered outlets
// (verified: {"outletId":"playbill",...} / {"outletId":"broadwayworld",...}),
// so an unfiltered link scan would count the roundup page's own nav/footer/
// related-article self-links as a "review outlet." scrape-playbill-verdict.js
// hits the identical problem and hand-excludes these exact domains from its
// production link walk; mirrored here rather than re-derived.
const SELF_DOMAINS_BY_SOURCE = {
  'playbill-verdict': new Set(['playbill.com', 'playbillder.com', 'playbillstore.com', 'playbillvault.com', 'playbilltravel.com']),
  'bww-roundup': new Set(['broadwayworld.com']),
};

function countDistinctReviewOutlets(html, source) {
  if (!html) return 0;
  let doc;
  try { doc = new JSDOM(html).window.document; } catch { return 0; }
  const selfDomains = SELF_DOMAINS_BY_SOURCE[source] || new Set();

  const ids = new Set();
  for (const script of doc.querySelectorAll('script[type="application/ld+json"]')) {
    let parsed;
    try {
      parsed = JSON.parse(script.textContent);
    } catch {
      try { parsed = JSON.parse(sanitizeBwwJsonLd(script.textContent)); } catch { continue; }
    }
    const items = jsonLdItems(parsed);
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const postings = [];
      if (item['@type'] === 'BlogPosting') postings.push(item);
      if (item['@type'] === 'LiveBlogPosting' && Array.isArray(item.liveBlogUpdate)) {
        for (const u of item.liveBlogUpdate) {
          if (u && u['@type'] === 'BlogPosting') postings.push(u);
        }
      }
      for (const posting of postings) {
        try {
          const outletRaw = outletNameFromBlogPosting(posting);
          if (outletRaw && isRegisteredOutlet(outletRaw)) ids.add(normalizeOutlet(outletRaw));
        } catch {
          // Uncontrolled third-party JSON-LD — one malformed entry must never
          // crash the whole daily batch run (or even this one candidate).
        }
      }
    }
  }

  const container =
    doc.querySelector('article, .article-content, .article-body, .entry-content, main') || doc.body;
  if (container) {
    for (const a of container.querySelectorAll('a[href]')) {
      const href = a.getAttribute('href');
      if (!href) continue;
      let hostname = null;
      try { hostname = new URL(href, 'https://example.invalid').hostname.replace(/^www\./, ''); } catch { /* relative/malformed — resolveOutletFromUrl below handles or drops it */ }
      if (hostname && selfDomains.has(hostname)) continue;
      let resolved = null;
      try { resolved = resolveOutletFromUrl(href); } catch { resolved = null; }
      if (resolved && resolved.outletId) ids.add(resolved.outletId);
    }
  }

  return ids.size;
}

// Boundary markers for the NO-venue-in-headline case (placeholder slugs like
// "… Opens Off-Broadway"). Deliberately does NOT include a bare " at " — when
// there is no venue clause, an "at" is part of the title (e.g. "Dinner at
// Eight") and must not cut it. (ship-check P1)
const TITLE_BOUNDARY_RE =
  /\s+(?:opens?|arrives?|returns?|begins?|comes\s+to|now\s+playing|premieres?)\b|\s+(?:on|off)[-\s]broadway\b|\s*[—–]\s*|,\s+(?:starring|featuring|with)\b/i;

function extractTitleFromHeadline(headline) {
  const h = String(headline || '').trim();
  const m = h.match(TITLE_BOUNDARY_RE);
  const cut = m ? h.slice(0, m.index) : h;
  return cut.replace(/[,—–\-:\s]+$/, '').trim();
}

function extractMetaDate(doc) {
  const meta = doc.querySelector('meta[property="article:published_time"]');
  const c = meta && meta.getAttribute('content');
  return c && c.trim() ? c.trim() : null;
}

/**
 * Scan only the LEDE for "at (the) <Venue>". A review-roundup lede is about
 * the subject show ("SHOW … opened at VENUE"); scanning deeper risks grabbing
 * a different production's theater from a "fresh off her run at the Booth"
 * aside. First <p> only, first 400 chars, FIRST match. (ship-check P1)
 */
function extractVenueFromBody(doc) {
  const firstP = doc.querySelector('article p, p');
  const text = firstP ? (firstP.textContent || '').replace(/\s+/g, ' ').slice(0, 400) : '';
  const hv = findVenueMatch(text, /* preferLast */ false);
  if (hv) return hv.venue;

  // Fallback: meta description. Some BWW templates (regional Review Roundups
  // in particular — "3 Summers of Lincoln" / La Jolla Playhouse, task #722)
  // don't wrap review content in a real <article>/<p> at all: the DOM's
  // first <p> in document order is nav/breadcrumb chrome ("Broadway + NYC"),
  // so the body-paragraph scan above finds nothing. The meta description is
  // publisher-authored summary text that reliably states "...now playing at
  // VENUE..." even when the visible markup doesn't.
  const meta =
    doc.querySelector('meta[name="description"]')?.getAttribute('content') ||
    doc.querySelector('meta[property="og:description"]')?.getAttribute('content') ||
    '';
  if (!meta) return null;

  // Meta description is a single unstructured sentence, unlike the article
  // body — a stray "fresh off her run at [OTHER VENUE]" aside is more likely
  // to land here than in a review's opening paragraph. If the description
  // names more than one distinct venue, which one is "the" venue is
  // genuinely ambiguous — bail rather than silently trusting whichever the
  // regex happened to match first (ship-check adversarial review P1, task
  // #722). A null venue just means this candidate falls through to
  // rejection, never a wrong write.
  const re = new RegExp(HEADLINE_VENUE_RE.source, 'ig');
  const distinctVenues = new Set();
  let m;
  while ((m = re.exec(meta)) !== null) {
    distinctVenues.add(cleanVenue(m[1]));
  }
  if (distinctVenues.size > 1) return null;

  const mv = findVenueMatch(meta, /* preferLast */ false);
  return mv ? mv.venue : null;
}

function cleanVenue(raw) {
  const v = String(raw || '').replace(/\s+/g, ' ').replace(/^the\s+/i, '').trim();
  return v || null;
}

function titleCaseIfShout(s) {
  // If the title is mostly uppercase (BWW SHOUT), title-case it; otherwise
  // leave the publisher's casing (Playbill uses normal case).
  const letters = s.replace(/[^A-Za-z]/g, '');
  if (letters && letters === letters.toUpperCase()) return titleCaseShout(s);
  return s;
}

/**
 * A typo iff the normalized reference title and body title differ by a SMALL
 * edit distance (1..3). 0 == clean match. >3 == genuinely different strings
 * (slug abbreviation, wrong article) — that's a 'title-mismatch', not a typo.
 */
/**
 * Same normalization, but with parenthesised text UNWRAPPED rather than
 * dropped: "Two Strangers (Carry a Cake Across New York)" -> "two strangers
 * carry a cake across new york".
 *
 * normalizeTitle() strips parentheticals on purpose — they are usually venue or
 * composer noise ("Cable Street (59e59)"). But some shows carry a parenthesised
 * SUBTITLE that is genuinely part of the name, and sources disagree on whether
 * to include the brackets. BWW's slug spells it out while its body keeps the
 * brackets, so the two normalized to "two strangers carry a cake across new
 * york" vs "two strangers at a r t" — a 30-char edit distance on what is in
 * fact the same show (observed live, run 31029032996: the CORRECT roundup was
 * rejected as title-mismatch, so the show could not be auto-added).
 */
function unwrapParenTitle(s) {
  return String(s || '').replace(/[()[\]]/g, ' ');
}

/**
 * Drop a trailing " at <venue>" clause: BWW body titles are headline-shaped
 * ("TWO STRANGERS (...) at A.R.T.") while the slug carries the bare title.
 * Applied only to the loosened comparison below, never to the strict one, and
 * only to the TRAILING clause — a title with "at" mid-string is untouched.
 */
/**
 * Does a trailing "at X" clause actually name a VENUE?
 *
 * This is the guard that makes venue-stripping safe. "Dinner at Eight" and
 * "Meet Me at the Fair" are real shows whose "at" clause is part of the NAME;
 * blindly stripping it made a request for "Dinner" match the "Dinner at Eight"
 * roundup, which would have written the WRONG show into shows.json. A venue
 * clause names a theatre — so require it to look like one: a theatre keyword,
 * a known Broadway-feeder venue, or a house initialism ("A.R.T.", "BAM").
 * Anything else is treated as part of the title and left alone.
 */
const VENUE_KEYWORD_RE =
  /\b(?:theat(?:re|er)s?|playhouse|cent(?:er|re)|stage|hall|arena|rep(?:ertory)?|globe|forum|opera|auditorium|pavilion|amphitheat(?:re|er)|festival|drama)\b/i;
const VENUE_INITIALISM_RE = /^(?:the\s+)?(?:[A-Z]\.){2,}[A-Z]?\.?$|^(?:the\s+)?[A-Z]{2,6}$/;

function isVenueLikeClause(clause) {
  const c = String(clause || '').trim().replace(/[.,;]+$/, '');
  if (!c) return false;
  // A known feeder venue or a house initialism ("A.R.T.") is conclusive.
  if (feederVenueCity(c)) return true;
  if (VENUE_INITIALISM_RE.test(c)) return true;
  // Otherwise a venue keyword is necessary but NOT sufficient: a real venue
  // clause names a specific house ("the St. James Theatre", "La Jolla
  // Playhouse"), whereas a BARE keyword is ordinary English that belongs to the
  // title — "Meet Me at the Forum" and "A Night at the Stage" both stripped to
  // a one-word stem and false-matched, the same defect as "Dinner"/"Dinner at
  // Eight" (ship-check adversarial review, 2026-08-05). Require a proper-noun
  // word ALONGSIDE the keyword, ignoring a leading article.
  const words = c.replace(/^the\s+/i, '').split(/\s+/).filter(Boolean);
  return words.length >= 2 && VENUE_KEYWORD_RE.test(c);
}

/**
 * Drop a trailing " at <venue>" clause — but ONLY when that clause really names
 * a venue (see isVenueLikeClause). BWW body titles are headline-shaped
 * ("TWO STRANGERS (...) at A.R.T.") while the slug carries the bare title.
 * Applied only to the loosened comparison below, never to the strict one, and
 * only to the TRAILING clause — a title with "at" mid-string is untouched.
 */
function stripTrailingVenueClause(s) {
  const str = String(s || '');
  const m = /\s+at\s+([^,;]*)$/i.exec(str);
  if (!m) return str;
  if (!isVenueLikeClause(m[1])) return str;
  return str.slice(0, m.index);
}

/**
 * Trailing editorial furniture aggregators bolt onto a headline:
 * "THE OUTSIDERS World Premiere", "GYPSY Opens Tonight",
 * "HADESTOWN Celebrates Opening Night". These describe the EVENT, not the
 * show, so the slug ("The-Outsiders") and the body headline disagree by
 * several words and classifyTitleDelta called it a mismatch — which is why a
 * request for "The Outsiders" was refused against its own correct La Jolla
 * roundup (dry run, 2026-08-05).
 *
 * Deliberately a CLOSED list of known phrases, not a general "strip trailing
 * words" rule: an open-ended trim would eat real subtitles. Applied only to the
 * loosened comparison, which demands exact equality and a substantial stem.
 *
 * The trailing "starring/featuring ..." alternation is the same class of
 * furniture: Playbill's Verdict headlines append the cast WITHOUT a comma
 * ("Rhinoceros Starring Paul Giamatti and John Turturro"), so
 * TITLE_BOUNDARY_RE - which anchors on ", starring" - never cuts it. Left in,
 * the credit becomes the public show title and the id derived from it, the
 * same way "THE OUTSIDERS World Premiere" reached the catalog on 2026-08-05.
 * cleanCandidateTitle's keep-the-original guard still covers the degenerate
 * case where stripping would leave nothing ("Starring" stays "Starring").
 */
const EDITORIAL_SUFFIX_RE =
  /\s+(?:(?:world|us|u\.s\.|american|west\s+coast|east\s+coast|broadway|off-broadway|london|regional|national)\s+)?(?:premiere|revival|transfer|tour)\b|\s+(?:opens?|opening|begins?|starts?|launches?|celebrates?|kicks?\s+off)(?:\s+(?:tonight|today|night|performances|previews|its\s+run))?\b|\s+opening\s+night\b|\s+(?:starring|featuring)\s+\S.*$/gi;

function stripEditorialSuffix(s) {
  let out = String(s || '');
  // Repeat: "World Premiere Opens" needs two passes ("...Opens" then "...Premiere").
  for (let i = 0; i < 4; i++) {
    const next = out.replace(EDITORIAL_SUFFIX_RE, '').trim();
    if (next === out) break;
    out = next;
  }
  return out;
}

/**
 * The title to WRITE for a candidate: the show's name, not the headline.
 *
 * Aggregator headlines describe an event at a venue, so the raw extracted title
 * carries both ("THE OUTSIDERS World Premiere",
 * "TWO STRANGERS (CARRY A CAKE ACROSS NEW YORK) at A.R.T."). Written straight
 * through, that becomes the public show title AND the id/slug derived from it.
 *
 * Reuses the exact strippers the loosened matcher uses, so what we write is
 * consistent with what we match on. Shouty all-caps is restored to title case
 * via the existing titleCaseShout. Parentheses are deliberately NOT unwrapped —
 * a parenthesised subtitle is part of the real name
 * ("Two Strangers (Carry a Cake Across New York)").
 *
 * Never returns empty: if stripping would leave nothing, the original wins.
 * A slightly noisy title is recoverable; a blank one corrupts the catalog.
 */
const EDITORIAL_VOCAB = new Set([
  'world', 'us', 'american', 'west', 'east', 'coast', 'broadway', 'london',
  'regional', 'national', 'premiere', 'revival', 'transfer', 'tour', 'opens',
  'opening', 'night', 'begins', 'starts', 'launches', 'celebrates', 'kicks',
  'off', 'performances', 'previews', 'the', 'its', 'run', 'a', 'an',
]);

/** Is every remaining word editorial furniture? Then we stripped the title. */
function isAllEditorial(text) {
  const words = String(text || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean);
  return words.length > 0 && words.every((w) => EDITORIAL_VOCAB.has(w));
}

function cleanCandidateTitle(raw) {
  const original = String(raw || '').trim();
  if (!original) return original;
  const stripped = stripEditorialSuffix(stripTrailingVenueClause(original)).trim();
  // Keep the original when stripping leaves nothing, or leaves only more
  // editorial words — a show actually named "World Premiere" must not become
  // "World". A slightly noisy title is recoverable; a mangled one is not.
  const base = stripped && !isAllEditorial(stripped) ? stripped : original;
  const letters = base.replace(/[^A-Za-z]/g, '');
  if (!letters || letters !== letters.toUpperCase()) return base;
  // titleCaseShout only capitalises after whitespace, so "(CARRY" would become
  // "(carry". Capitalise after an opening bracket or quote too.
  return titleCaseShout(base).replace(/([([{"'\u2018\u201c])([a-z])/g, (_, p, c) => p + c.toUpperCase());
}

/**
 * True when an extracted title is still an aggregator's QUESTION about a
 * show rather than the show's name ("Were Reviewers 'Diggin' On' the TLC
 * Musical CrazySexyCool").
 *
 * Playbill writes freeform interrogative Verdict headlines that no closed
 * lead-in list will ever fully cover. When both the slug and the body carry
 * the SAME unparsed question, classifyTitleDelta sees two identical strings
 * and returns 'match' — the symmetry check cannot save us, and the question
 * becomes the public show title and the id derived from it.
 *
 * Deliberately narrow: an interrogative opener ALONE is not enough, because
 * real shows are named "How to Succeed in Business...", "What the
 * Constitution Means to Me" and "Is God Is". The title must ALSO name the
 * reviewers within a short window, which no real show title does. Erring
 * toward rejection is right here — a refused add costs a manual entry, a
 * false accept corrupts the catalog.
 */
const UNPARSED_QUESTION_RE =
  /^(?:was|were|is|are|did|do|does|has|have|how|what|why|when)\b[\s\S]{0,40}?\b(?:reviewers?|critics?|reviews?)\b/i;

function isUnparsedQuestionTitle(title) {
  return UNPARSED_QUESTION_RE.test(String(title || '').trim());
}

function classifyTitleDelta(refTitle, bodyTitle) {
  const a = normalizeTitle(refTitle || '');
  const b = normalizeTitle(bodyTitle || '');
  if (!a || !b) return 'unknown';
  if (a === b) return 'match';

  // Second opinion with parenthesised subtitles unwrapped. This can only ever
  // turn a mismatch/typo into a closer verdict, never reject something the
  // primary comparison accepted — the strict check above already returned.
  // EXACT equality only — deliberately NOT fed into the edit-distance branch
  // below. Stripping a venue clause shortens both strings, and on short titles
  // that turns a clear mismatch into a "typo": "Cats" vs "Dogs at the Palace"
  // collapses to "cats" vs "dogs", distance 3, which add-requested-show.js
  // accepts (it rejects only on 'mismatch'). Loosening is safe when it demands
  // the two titles be identical, and unsafe the moment it feeds a threshold.
  //
  // AND the surviving stem must be substantial. stripTrailingVenueClause()
  // cannot tell a venue from a title: "Dinner at Eight" and "Meet Me at the
  // Fair" are real shows whose "at" clause is part of the NAME. Without this
  // guard a request for "Dinner" matched the roundup for "Dinner at Eight" —
  // a false accept that would write the WRONG show into shows.json, which is
  // the exact failure this guard exists to prevent (ship-check adversarial
  // review, 2026-08-05). Two words and ten characters is enough to keep the
  // real case ("two strangers carry a cake across new york", "sunset blvd")
  // while refusing every one-word stem. Erring toward rejection is right here:
  // a refused add costs a manual entry, a false accept corrupts the catalog.
  const loosen = (s) =>
    normalizeTitle(stripEditorialSuffix(stripTrailingVenueClause(unwrapParenTitle(s))));
  const au = loosen(refTitle);
  const bu = loosen(bodyTitle);
  if (au && bu && au === bu) return 'match';

  // A BWW slug cannot say whether "All-Male" had a hyphen, so the slug side
  // reads "All Male" while the body headline keeps "All-Male", and
  // normalizeTitle() joins the hyphen ("allmale") but not the space. That
  // single-character gap landed in the 'typo' bucket and refused the RSC
  // "All-Male AS YOU LIKE IT" roundup (add-requested-show, 2026-10-09).
  // Exact equality with all whitespace removed is safe for the same reason as
  // the loosened check above: it demands identical letters, so it cannot turn
  // a real mismatch into a match.
  const squash = (s) => s.replace(/\s+/g, '');
  if (squash(a) === squash(b)) return 'match';

  const d = levenshteinDistance(a, b);
  if (d >= 1 && d <= 3) return 'typo';
  return 'mismatch';
}

function slugCollidesWith(title, existingSlugs) {
  if (!title) return false;
  return existingSlugs.has(slugify(title));
}

/**
 * Build the slug set used by every already-in-shows gate (extractor pre-fetch
 * skip, classify slug-collision, pruneUnmatchedAudit). Promoted regional/OB
 * shows carry `-regional-<year>` / `-off-broadway-<year>` suffixed slugs that
 * slugify(title) never equals — without the stripped variants every promoted
 * show re-fetches + re-stages + skip-duplicates DAILY, forever (QA 2026-07-08).
 */
function collisionSlugSet(shows) {
  const set = new Set();
  for (const s of Array.isArray(shows) ? shows : []) {
    if (!s || !s.slug) continue;
    set.add(s.slug);
    const stripped = s.slug.replace(/-(?:regional|off-broadway)-\d{4}$/, '');
    if (stripped !== s.slug) set.add(stripped);
    // Also index by TITLE-derived slug: a retitled show ("CrazySexyCool: The
    // TLC Musical", slug base "crazysexycool") must still collide with its
    // roundup's parsed title, or the article re-fetches daily (2026-07-10).
    if (s.title) set.add(slugify(s.title));
  }
  return set;
}

/**
 * Off-broadway/regional shows only — every candidate this pipeline discovers
 * is one of these two categories (classifyVenueMarket never assigns anything
 * else), so this is the correct universe for an "already known" check BEFORE
 * an article's venue is known (pre-fetch skip, audit-file pruning). Excluding
 * Broadway/West End shows closes the cross-market half of the blind spot
 * described below even though venue itself still can't be checked at these
 * two call sites.
 */
function obRegionalShows(shows) {
  return (Array.isArray(shows) ? shows : []).filter(
    (s) => s && (s.category === 'off-broadway' || s.category === 'regional')
  );
}

// venuesMatch (used by findKnownObShow below) now lives in deduplication.js
// (BRO-243, 2026-08-14) — generalized so every other automated-decision
// consumer of title-match.js's lossy canonicalVenue() reuses the same safe
// primitive instead of each hand-rolling its own copy of this fix. See that
// file's venuesMatch() docstring for the full rationale (task #1246 origin).

/**
 * The full venue-scoped "already known" check: title AND venue must both
 * match an off-broadway/regional show, never title alone — a bare title
 * match against the full 2,800+ show catalog collides with any unrelated
 * same-named show in any market or decade (ship-check P0, task #101,
 * 2026-08-11: a title-only prune dropped a brand-new "Hamlet" candidate
 * because an unrelated 2009 "Hamlet" shared its slug). Only usable once an
 * article's venue is known — i.e. AFTER fetch (classifyCandidate).
 *
 * @param {string} title
 * @param {string} venue
 * @param {Array} shows
 * @returns {{id:string}|null}
 */
function findKnownObShow(title, venue, shows) {
  if (!title || !venue) return null;
  const normalized = normalizeTitle(title);
  for (const s of obRegionalShows(shows)) {
    if (!s.title) continue;
    if (venuesMatch(venue, s.venue) && normalizeTitle(s.title) === normalized) {
      return { id: s.id };
    }
  }
  return null;
}

/**
 * Prune an unmatched-audit array (the *-unmatched.json the PV + BWW landing
 * scrapers write) of entries that no longer belong:
 *   - infrastructure slugs (site nav / legal / feeds) — never a show, so they
 *     would otherwise accumulate forever;
 *   - entries whose reference title now slug-collides with a show in
 *     shows.json — the show was matched or manually promoted since the entry
 *     was logged.
 *
 * TITLE-ONLY, deliberately: the raw unmatched-audit record ({url, slug,
 * title?}) has no venue — the article hasn't been fetched yet, and this
 * function never fetches (it runs inline in the scraper, before any HTML is
 * available). findKnownObShow() can't be used here for that reason.
 *
 * Callers MUST pass a MARKET-SCOPED existingSlugs (built from
 * `collisionSlugSet(obRegionalShows(shows))`, not the full catalog) — this is
 * the mitigation for the venue gap: it closes the cross-market half of the
 * blind spot (a new OB show can no longer collide with an old closed
 * Broadway/West End namesake) but NOT the within-OB/regional cross-venue
 * half (P1 task #1246, 2026-08-11, follow-up to the P0 above). That residual
 * risk is accepted here because pruning only controls audit-file growth /
 * re-fetch cost, not correctness — a wrongly-pruned genuinely-new show still
 * gets a second chance the moment extract-aggregator-candidates.js fetches
 * and venue-scopes it via findKnownObShow() (classifyCandidate) BEFORE this
 * function's next run prunes it again. A same-run ordering gap can still
 * lose that window (see extract-aggregator-candidates.js's pre-fetch gate for
 * the analogous tradeoff); closing it fully would require fetching here,
 * which defeats this function's purpose (cheap, network-free pruning).
 *
 * The scrapers route a now-matched article to their `matched` bucket, never
 * back into `unmatched`, so a pruned entry does NOT come back next run. Pruning
 * the MERGED (existing + this-run) set means infrastructure is dropped every
 * run even though the landing scan re-surfaces it — the file never persists it.
 *
 * @param {Array} entries  the merged unmatched-audit records
 * @param {object} opts
 * @param {'playbill-verdict'|'bww-roundup'} opts.source  picks the referenceTitle strategy
 * @param {Set<string>} opts.existingSlugs  MARKET-SCOPED slugs already in shows.json (off-broadway/regional only)
 * @returns {{kept: Array, pruned: number}}
 */
function pruneUnmatchedAudit(entries, { source, existingSlugs } = {}) {
  const slugs = existingSlugs instanceof Set ? existingSlugs : new Set();
  const kept = [];
  let pruned = 0;
  for (const e of Array.isArray(entries) ? entries : []) {
    if (!e || typeof e !== 'object') continue;
    if (isInfrastructureSlug(e.slug) || isInfrastructureSlug(e.url)) { pruned++; continue; }
    const ref = referenceTitle(source, e);
    if (ref && slugCollidesWith(ref, slugs)) { pruned++; continue; }
    kept.push(e);
  }
  return { kept, pruned };
}

/**
 * Remove already-classified candidates from the STAGING file
 * (data/audit/ob-venue-candidates.json) whose (title, venue) now matches a
 * show already in shows.json. This is the staging-file counterpart to
 * pruneUnmatchedAudit (which cleans the *-unmatched.json audit inputs).
 *
 * Why this exists: the daily CI promotion (promote-ob-venue-candidates.js
 * --regional-only) explicitly skips every non-regional candidate untouched —
 * `if (regionalOnly && c.category !== 'regional') { remainingStaged.push(c);
 * continue; }` — so findExistingMatch() (the jaccard/subtitle dedupe against
 * shows.json) never runs for OB candidates on the scheduled path. The only
 * code that removes a stale OB candidate is the operator-run default mode,
 * which nothing schedules. A candidate whose show gets added to shows.json
 * through ANY other route (manual add, feedback pipeline, a later promote run
 * for a DIFFERENT batch) then sits in staging — and in the health-check "OB
 * Discovery — Action Needed" digest — forever. Found 2026-08-11: "Dad Don't
 * Read This" (closed 2026-06) and "Rosie O'Donnell: Common Knowledge" (closed)
 * were both still staged, false-positive noise for shows that were never
 * missing.
 *
 * MUST be venue-scoped, not title-only (adversarial ship-check review
 * 2026-08-11): shows.json holds 2,800+ productions across every market and
 * decade, so a bare slugCollidesWith(title) check would prune a brand-new
 * production that merely shares a title with an unrelated closed show
 * anywhere in the catalog ("Hamlet", "The Seagull", ...) — silently erasing
 * exactly the discovery signal this task exists to surface. Requiring
 * venuesMatch(candidate.venue, existing.venue) too means a title collision
 * alone is never enough to delete (see venuesMatch's header for why that's
 * NOT the same as title-match.js's looser canonicalVenue()).
 *
 * Deliberately exact (normalized-title + venue) match only — not the fuller
 * jaccard/subtitle-variant match promote-ob-venue-candidates.js's
 * findExistingMatch() uses. This runs on every extract-aggregator-
 * candidates.js invocation (daily, no extra fetches) and only needs to catch
 * the common case: the exact show, at the exact venue, now exists. A
 * near-miss that only jaccard would catch stays staged for the operator
 * path — a false negative here is harmless (residual staged noise); a false
 * positive silently drops a real new show, so this stays conservative.
 *
 * @param {Array} staged  data/audit/ob-venue-candidates.json contents
 * @param {Array} shows  shows.json shows array
 * @param {object} [options] - Date-validation options for the stub backfill gate.
 * @returns {{kept: Array, pruned: Array}}
 */
function pruneStagedCandidates(staged, shows, options = {}) {
  const kept = [];
  const pruned = [];
  for (const c of Array.isArray(staged) ? staged : []) {
    if (!c || typeof c !== 'object') continue;
    if (!c.title) { kept.push(c); continue; }
    const match = findKnownObShow(c.title, c.venue, shows);
    if (match) {
      // The daily extractor runs before the promoter. Leave dated listings
      // that can fill an existing stub's null dates for that guarded writer.
      const { datedBackfillFor } = require('./ob-venue-date-backfill');
      const row = shows.find(s => s.id === match.id);
      if (datedBackfillFor(c, row, options)) { kept.push(c); continue; }
      pruned.push({ ...c, matchedShowId: match.id });
    } else {
      kept.push(c);
    }
  }
  return { kept, pruned };
}

/**
 * The best title we can name BEFORE fetching: PV ships a `title` on the audit
 * record; BWW only a slug (parse it). Lets the driver skip a fetch when the
 * show is already in shows.json — which is the common case for an unmatched
 * URL that lingers in the audit file after the show was manually promoted.
 * (ship-check P0 — without this, every promoted show re-fetches weekly.)
 */
function referenceTitle(source, record) {
  if (record && record.title) return record.title;
  if (source === 'bww-roundup') return parseBwwSlugTitle(record.slug || '').title;
  return null;
}

/**
 * Classify ONE unmatched audit record into accept (a staging candidate) or
 * reject (with a reason). Pure: `html` is supplied by the driver.
 *
 * @param {object} args
 * @param {'playbill-verdict'|'bww-roundup'} args.source
 * @param {object} args.record  the raw audit entry {url, slug, title?, reason?, firstSeen?}
 * @param {string|null} args.html  fetched article HTML (null if fetch skipped/failed)
 * @param {Array} args.shows  shows.json shows array — venue is known by this
 *   point (fields.venue, checked above), so the slug-collision guard below can
 *   be fully venue-scoped via findKnownObShow, unlike the pre-fetch gates that
 *   only have a title to go on.
 * @returns {{status:'accept', candidate:object} | {status:'reject', reason:string, detail?:string}}
 */
// Broadway-feeder regional theatres (the "out-of-market but Broadway-bound"
// watchlist, memory/project_regional_expansion_watchlist.md). A candidate whose
// venue matches gets category 'regional' instead of 'off-broadway': the OB
// promoter's Playbill-OB/Lortel cross-validation can never confirm a DC or
// Chicago production, so these auto-promote off the roundup page itself
// (promote-ob-venue-candidates.js --regional-only; user rule 2026-07-08: a PV
// Verdict / BWW Review Roundup page IS the go-live signal) — before that,
// CrazySexyCool (Arena Stage) sat undiscovered in staging for 6 days (2026-07).
// One table drives BOTH classification (classifyVenueMarket) and the promoted
// show entry's "Venue, City, ST" string (feederVenueCity) — a venue can never
// classify regional without a city and vice versa.
// NOTE: no bare "A.R.T." pattern — "A.R.T./New York Theatres" is a real NYC
// Off-Broadway rental complex; PV/BWW articles spell Cambridge's venue out.
//
// EACH ENTRY MATCHES THE COMPANY NAME **AND** ITS STAGE/HALL NAMES (2026-08-05,
// owner decision). Aggregators routinely name the hall, not the company:
// BroadwayWorld filed Two Strangers under "A.R.T.'s Loeb Drama Center", which
// matched nothing here, so a genuine Cambridge tryout classified 'off-broadway'
// and was refused by add-requested-show. The company was already allowlisted —
// only its stage name was missing. Users talk this way too ("The Weiss at La
// Jolla", GH #542). Stage names are included ONLY where unambiguous: generic
// ones ("Owen Theatre", "The Yard", "White Theatre") are deliberately omitted
// rather than risk classifying an unrelated production as a Broadway feeder.
const REGIONAL_FEEDER_VENUES = [
  // Loeb Drama Center is A.R.T. Cambridge's mainstage — safe where bare
  // "A.R.T." is not, since A.R.T./New York has no hall by that name.
  { re: /\bamerican repertory theat(?:er|re)\b|\bloeb drama cent(?:er|re)\b/i, city: 'Cambridge, MA', domain: 'americanrepertorytheater.org' },
  // Mandell Weiss Theatre/Forum + Potiker Theatre are La Jolla Playhouse halls.
  { re: /\bla jolla playhouse\b|\bmandell weiss\b|\bweiss (?:theat(?:re|er)|forum)\b|\bpotiker theat(?:re|er)\b/i, city: 'La Jolla, CA', domain: 'lajollaplayhouse.org' },
  // Lowell Davies Festival Theatre + Shiley Stage are Old Globe stages.
  { re: /\bold globe\b|\blowell davies\b|\bshiley stage\b/i, city: 'San Diego, CA', domain: 'theoldglobe.org' },
  // Roda + Peet's are Berkeley Rep's two houses.
  { re: /\bberkeley rep(?:ertory)?\b|\broda theat(?:re|er)\b|\bpeet'?s theat(?:re|er)\b/i, city: 'Berkeley, CA', domain: 'berkeleyrep.org' },
  { re: /\bgoodman(?: theatre| theater)?\b|\balbert theat(?:re|er)\b/i, city: 'Chicago, IL', domain: 'goodmantheatre.org' },
  { re: /\bsteppenwolf\b/i, city: 'Chicago, IL', domain: 'steppenwolf.org' },
  { re: /\bchicago shakespeare\b/i, city: 'Chicago, IL', domain: 'chicagoshakes.com' },
  { re: /\b(?:arena stage|kreeger|fichandler)\b/i, city: 'Washington, DC', domain: 'arenastage.org' },
  { re: /\bshakespeare theatre company\b/i, city: 'Washington, DC', domain: 'shakespearetheatre.org' },
  { re: /\bamerican conservatory theater\b|\btoni rembe\b/i, city: 'San Francisco, CA', domain: 'act-sf.org' },
  { re: /\b5th avenue theatre\b/i, city: 'Seattle, WA', domain: '5thavenue.org' },
  { re: /\bpaper mill playhouse\b/i, city: 'Millburn, NJ', domain: 'papermill.org' },
  { re: /\balliance theatre\b|\bcoca-?cola stage\b/i, city: 'Atlanta, GA', domain: 'alliancetheatre.org' },
  { re: /\b(?:center theatre group|ahmanson|mark taper)\b/i, city: 'Los Angeles, CA', domain: 'centertheatregroup.org' },
  // Wider LORT houses (BRO-4509, owner 2026-10-02: "let the number of reviews
  // decide"). The NYT fall 2026 preview listed 12 reviewed runs at houses this
  // table missed, so their roundups classified off-broadway and never promoted.
  // None of these patterns matches any existing non-regional venue in shows.json.
  { re: /\bhuntington (?:avenue )?theat(?:re|er)(?: company)?\b|\bcalderwood pavilion\b/i, city: 'Boston, MA', domain: 'huntingtontheatre.org' },
  { re: /\bgoodspeeds?\b|\bterris theat(?:re|er)\b/i, city: 'East Haddam, CT', domain: 'goodspeed.org' },
  { re: /\btrinity rep(?:ertory)?\b/i, city: 'Providence, RI', domain: 'trinityrep.com' },
  { re: /\blong wharf\b/i, city: 'New Haven, CT', domain: 'longwharf.org' },
  { re: /\byale rep(?:ertory)?\b/i, city: 'New Haven, CT', domain: 'yalerep.org' },
  { re: /\bnorthlight theat(?:re|er)\b/i, city: 'Evanston, IL', domain: 'northlight.org' },
  { re: /\bvictory gardens\b/i, city: 'Chicago, IL', domain: 'victorygardens.org' },
  { re: /\bpasadena playhouse\b/i, city: 'Pasadena, CA', domain: 'pasadenaplayhouse.org' },
  { re: /\bgeffen playhouse\b/i, city: 'Los Angeles, CA', domain: 'geffenplayhouse.org' },
  { re: /\blaguna playhouse\b/i, city: 'Laguna Beach, CA', domain: 'lagunaplayhouse.com' },
  { re: /\bguthrie theat(?:re|er)\b|\bwurtele thrust stage\b/i, city: 'Minneapolis, MN', domain: 'guthrietheater.org' },
  { re: /\bseattle rep(?:ertory)?\b|\bbagley wright theat(?:re|er)\b/i, city: 'Seattle, WA', domain: 'seattlerep.org' },
  { re: /\bdallas theat(?:re|er) center\b|\bwyly theat(?:re|er)\b/i, city: 'Dallas, TX', domain: 'dallastheatercenter.org' },
  // Denver: the company and its own halls only. A bare "Denver Center (for the
  // Performing Arts)" also covers the Buell, DCPA's touring Broadway house, so a
  // national-tour stop would wrongly promote as a regional production.
  { re: /\b(?:denver center|dcpa) theat(?:re|er) company\b|\b(?:wolf|space|singleton|kilstrom) theat(?:re|er)\b.*\b(?:denver|dcpa)\b|\b(?:denver|dcpa)\b.*\b(?:wolf|space|singleton|kilstrom) theat(?:re|er)\b/i, city: 'Denver, CO', domain: 'denvercenter.org' },
  // Next tier of US/Canadian houses with a record of Broadway-bound or
  // star-led work (BRO-4923, 2026-10-09). Before this a roundup for any of them
  // classified off-broadway, failed the canonical-NYC-venue check and sat
  // unpromoted (Dolly's Nashville tryout needed a hand-add the same way).
  // Deliberately NOT listed: Kennedy Center (its Opera House hosts national
  // tours, the DCPA/Buell problem above), Signature Theatre (the NYC
  // Off-Broadway Signature shares the name), Studio Theatre, The Muny
  // (reverse-discovery drops it on purpose, BWW_NON_NYC_RE).
  { re: /\boregon shakespeare festival\b|\bangus bowmer theat(?:re|er)\b/i, city: 'Ashland, OR', domain: 'osfashland.org' },
  { re: /\bhartford stage\b/i, city: 'Hartford, CT', domain: 'hartfordstage.org' },
  { re: /\bmccarter theat(?:re|er)(?: center)?\b/i, city: 'Princeton, NJ', domain: 'mccarter.org' },
  { re: /(?<!\bpan )\balley theat(?:re|er)\b/i, city: 'Houston, TX', domain: 'alleytheatre.org' },
  { re: /\bstratford festival\b/i, city: 'Stratford, ON', domain: 'stratfordfestival.ca' },
  { re: /\bshaw festival\b/i, city: 'Niagara-on-the-Lake, ON', domain: 'shawfest.com' },
  { re: /\bford['’]?s theat(?:re|er)\b/i, city: 'Washington, DC', domain: 'fords.org' },
  { re: /\bwilliamstown theat(?:re|er) festival\b/i, city: 'Williamstown, MA', domain: 'wtfestival.org' },
  { re: /\bbarrington stage\b/i, city: 'Pittsfield, MA', domain: 'barringtonstageco.org' },
  { re: /\bcleveland play ?house\b/i, city: 'Cleveland, OH', domain: 'clevelandplayhouse.com' },
  { re: /\btwo river theat(?:re|er)\b/i, city: 'Red Bank, NJ', domain: 'tworivertheater.org' },
  { re: /\bcincinnati playhouse\b/i, city: 'Cincinnati, OH', domain: 'cincyplay.com' },
  { re: /\bwestport country playhouse\b/i, city: 'Westport, CT', domain: 'westportplayhouse.org' },
  { re: /\barden theat(?:re|er) company\b/i, city: 'Philadelphia, PA', domain: 'ardentheatre.org' },
  { re: /\bgeorge street playhouse\b/i, city: 'New Brunswick, NJ', domain: 'georgestreetplayhouse.org' },
  // UK feeder venues (added 2026-08-13, card #1405): Game of Thrones: The Mad
  // King (RSC, world premiere) sat 3 days with reviews-but-no-shows.json-entry
  // because this table was US-only — classifyVenueMarket() fell through to
  // 'off-broadway' for the RSC venue, and the OB promoter's Playbill-OB/Lortel
  // cross-validation can never confirm a UK production, so it silently never
  // promoted. "City" has no state suffix (UK, not US) — feederVenueCity()
  // and buildRegionalShowEntry just concatenate venue+city either way.
  // Sourced from data/uk-regional-venues.json (word-bounded here) so
  // src/lib/market-utils.ts's getMarketCountry/getMarketCurrency — which
  // needs the same UK-vs-US regional signal to stop defaulting every
  // regional show to $ — reads the identical list instead of a hand-kept
  // duplicate that can drift. "RSC" alone is intentionally excluded from the
  // JSON (too short, collides with other acronym usage the way bare "A.R.T."
  // would). Swan Theatre/The Other Place are RSC's other Stratford stages
  // but are too generic a name to allowlist bare (same rationale as "Owen
  // Theatre" etc above) — only the flagship hall is matched until a real
  // BWW/PV article is seen using the stage name instead of the company name.
  ...require('../../data/uk-regional-venues.json').map(({ match, city, domain }) => ({
    // Unicode-aware word edges: plain \b treats "Ò" as a non-word char, so "òran mór" never matched.
    re: new RegExp(`(?<![\\p{L}\\p{N}_])${match.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}_])`, 'iu'),
    city,
    domain,
  })),
];

// Dash-joined city names from the table above, for stripping a leading
// possessive in a BWW slug ("La-Jollas-3-SUMMERS-OF-LINCOLN" — task #722).
// Multi-word cities first so "San-Diego" doesn't shadow-match "San-..." alone.
const REGIONAL_CITY_SLUG_LEAD_RE = (() => {
  const cities = [...new Set(REGIONAL_FEEDER_VENUES.map((v) => v.city.split(',')[0].trim()))]
    .sort((a, b) => b.length - a.length)
    .map((c) => c.replace(/\s+/g, '-'));
  return new RegExp(`^(?:${cities.join('|')})s-`, 'i');
})();

/** City string for a Broadway-feeder regional venue, or null if not one. */
function feederVenueCity(venue) {
  if (!venue) return null;
  const hit = REGIONAL_FEEDER_VENUES.find(v => v.re.test(venue)) || houseOfRoom(venue);
  return hit ? hit.city : null;
}

function classifyVenueMarket(venue) {
  return feederVenueCity(venue) ? 'regional' : 'off-broadway';
}

function classifyCandidate({ source, record, html, shows }) {
  const slug = record.slug || '';
  if (isInfrastructureSlug(slug) || isInfrastructureSlug(record.url || '')) {
    return { status: 'reject', reason: 'infrastructure' };
  }
  // PV low-confidence entries already matched a show — not a new candidate.
  if (record.reason === 'low-confidence') {
    return { status: 'reject', reason: 'low-confidence-existing-match' };
  }

  // Reference title for typo detection: PV ships a `title`; BWW only a slug.
  let refTitle = record.title || null;
  let slugPlaceholder = false;
  if (source === 'bww-roundup') {
    const parsed = parseBwwSlugTitle(slug);
    refTitle = refTitle || parsed.title;
    slugPlaceholder = parsed.placeholder;
  }

  if (!html) {
    return { status: 'reject', reason: 'fetch-failed' };
  }
  if (isBotShell(html)) {
    return { status: 'reject', reason: 'bot-shell' };
  }

  const fields = extractArticleFields(html);
  if (!fields.title) {
    return { status: 'reject', reason: 'no-title' };
  }
  // A headline whose question survived every lead-in stripper is not a show
  // name. Surface it for a human to extend PV_HEAD_PATTERNS rather than
  // minting a show called "Were Reviewers Diggin On ...".
  if (isUnparsedQuestionTitle(fields.title)) {
    return { status: 'reject', reason: 'unparsed-headline', detail: `title="${fields.title}"` };
  }

  // Typo check BEFORE venue check so a typo'd slug (CELEBRITY-AUTOPBIOGRAPHY)
  // surfaces as 'typo-detected' for a human to fix the scraper, rather than
  // hiding behind a 'no-venue' rejection. (acceptance #2)
  const delta = classifyTitleDelta(refTitle, fields.title);
  if (delta === 'typo') {
    return { status: 'reject', reason: 'typo-detected', detail: `slug="${refTitle}" body="${fields.title}"` };
  }
  if (delta === 'mismatch') {
    return { status: 'reject', reason: 'title-mismatch', detail: `slug="${refTitle}" body="${fields.title}"` };
  }

  if (!fields.venue) {
    return { status: 'reject', reason: slugPlaceholder ? 'placeholder-venue-no-theater' : 'no-venue' };
  }
  if (!fields.date) {
    return { status: 'reject', reason: 'no-date' };
  }

  // Guard against a slug collision overwriting an existing show. Venue-scoped
  // (title AND venue must both match) — fields.venue is known here, so unlike
  // the pre-fetch gates this can use the full check (P1 task #1246,
  // 2026-08-11): a title-only guard here would reject a brand-new same-named
  // show at a different venue, exactly the P0 findKnownObShow's header
  // describes.
  const knownMatch = findKnownObShow(fields.title, fields.venue, shows);
  if (knownMatch) {
    return { status: 'reject', reason: 'slug-collision', detail: `${slugify(fields.title)} @ ${knownMatch.id}` };
  }

  // Shape matches a venue-listing-discover staging entry. The promoter recomputes
  // canonicalVenue(venue) itself, so we don't carry a (would-go-stale) copy.
  //
  // corroborations: other sources that also surfaced this same candidate
  // (e.g. a critic-listing post AND a later BWW roundup for the same show).
  // Provenance DATA on the record, not a property of a shared gate — a
  // promotion rule can read it, but no rule REQUIRES it to be non-empty
  // (S2, task #995: a rule whose corroborators nobody builds confirms
  // nothing — see decideCriticListingPromotion in ob-cross-validation.js).
  // Optional; defaults to [] so every existing caller/candidate is unaffected.
  // The DISPLAY title, cleaned of headline furniture. fields.title comes from a
  // news headline, so it carries the event description and the venue clause:
  // the two shows added on 2026-08-05 landed in the public catalog as
  // "THE OUTSIDERS World Premiere" and
  // "TWO STRANGERS (CARRY A CAKE ACROSS NEW YORK) at A.R.T." — which is what a
  // visitor would have read on the show page, and what the id/slug were derived
  // from. Only the written record is cleaned; every comparison above still runs
  // on the raw headline, so no classification or dedupe decision shifts.
  const displayTitle = cleanCandidateTitle(fields.title);
  const candidate = {
    title: displayTitle,
    venue: fields.venue,
    // Slug stays derived from the RAW headline, NOT the cleaned title. The
    // nightly crawl's already-in-shows gate compares slugify(RAW headline)
    // against collisionSlugSet(shows), which indexes each show's slug, its
    // market-suffix-stripped slug, and slugify(show.title). Cleaning the slug
    // too removes every raw-derived member of that set, so the gate stops
    // matching the very headline the show came from and the article re-fetches,
    // re-stages and re-dedupes EVERY NIGHT, forever — the exact failure
    // collisionSlugSet's own header warns about (QA 2026-07-08). Verified:
    // with a cleaned slug, slugCollidesWith('THE OUTSIDERS World Premiere')
    // returns false against the show it created.
    //
    // So identity (slug -> id) is deliberately unchanged and only the
    // user-visible title is cleaned. Renaming ids is a separate migration:
    // review records and audit trails reference them.
    slug: slugify(fields.title),
    source,
    sourceUrl: record.url || null,
    articlePublishedAt: fields.date,
    discoveredAt: record.firstSeen || fields.date || new Date().toISOString(),
    category: classifyVenueMarket(fields.venue),
    corroborations: [],
    // BRO-125: distinct review outlets this article names — the promotion
    // gate's real "enough critical signal" check (scripts/lib/review-
    // threshold.js), replacing the old bare roundup-exists proxy.
    reviewCount: countDistinctReviewOutlets(html, source),
  };
  return { status: 'accept', candidate };
}

module.exports = {
  sanitizeBwwJsonLd,
  cleanCandidateTitle,
  INFRASTRUCTURE_SLUG_RE,
  REGIONAL_FEEDER_VENUES,
  feederVenueCity,
  classifyVenueMarket,
  isInfrastructureSlug,
  isBotShell,
  jsonLdItems,
  isUnparsedQuestionTitle,
  parseBwwSlugTitle,
  extractArticleFields,
  classifyTitleDelta,
  slugCollidesWith,
  collisionSlugSet,
  obRegionalShows,
  venuesMatch,
  findKnownObShow,
  pruneUnmatchedAudit,
  pruneStagedCandidates,
  referenceTitle,
  classifyCandidate,
  titleCaseShout,
  countDistinctReviewOutlets,
};
