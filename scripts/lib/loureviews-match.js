'use strict';
/**
 * loureviews-match.js — pure matching helpers for the LouReviews blog poller.
 *
 * loureviews.blog is a WordPress blog run by Louise Penn, with a small team (byline-from-text.js reads who wrote it). Each review
 * post is one review by her, titled like:
 *   "Play review: The P Word at Bush Theatre"
 *   "Musical review: Avenue Q at Shaftesbury Theatre"
 *   "Opera review: Così fan tutte by English National Opera"
 * Non-reviews we must reject: film/home-media/book reviews, previews, interviews
 * ("Female theatre reviewers project: …"), and multi-show fringe roundups
 * ("Brighton Fringe reviews: A, and B").
 *
 * Extracted as a pure module (no I/O) so the poller's decision logic is unit
 * tested against real post-title fixtures (CLAUDE.md §15). The poller
 * (scripts/poll-loureviews.js) requires these; tests require them too.
 */

// Theatre review prefixes we accept. Deliberately excludes Film / Home media /
// Book / TV / Radio / Album / Digital (recorded) — those aren't live stage
// productions in our DB.
const ACCEPT_PREFIX = /^(play|musical|musical theatre|theatre|opera|dance|cabaret|concert|drama|gig theatre|circus)\s+review:\s*(.+)$/i;
const REJECT_PREFIX = /^(film|home media|book|tv|radio|album|digital play|digital|dvd|streaming|audio)\s+review/i;

// Words that carry no disambiguating signal in a title.
const GENERIC_WORDS = new Set(['the', 'a', 'an', 'of', 'and', 'to', 'in', 'at', 'on', 'for', 'by']);

// Meaningful words a candidate title may carry WITHOUT the post mentioning them
// (format suffixes / subtitles). A candidate word outside this set that the post
// doesn't match is a distinguishing word — e.g. "Future" in "Back to the Future"
// vs the post "I'll Be Back" — and blocks the match.
const ALLOWED_EXTRA = new Set(['musical', 'play', 'part', 'parts', 'live', 'concert', 'show']);

const fs = require('fs');
const path = require('path');
const { foldDiacritics } = require('./title-match');
const { normalizeUrl } = require('./poller-blocklist');
const { decodeHtmlEntities } = require('./text-cleaning');
const { isUkRegionalVenue, isUkTourVenue } = require('./market-label');
const { resolveMetroInfo } = require('./venue-metro');

function cleanTitleText(s) {
  return decodeHtmlEntities(String(s || '')).replace(/<[^>]+>/g, '').trim();
}

/**
 * Normalise a title for word-overlap matching: lowercase, entity-decode,
 * apostrophes/punctuation → spaces, collapse whitespace.
 */
function normalizeTitle(s) {
  return foldDiacritics(cleanTitleText(s))
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Parse a LouReviews post title into { showTitle } if it is a single-show stage
 * review, else null. Strips the "X review:" prefix and the trailing venue /
 * company qualifier (" at …", " by …", " – …", "(…)").
 */
function parseReviewPost(rawTitle) {
  const title = cleanTitleText(rawTitle);
  if (!title) return null;
  if (REJECT_PREFIX.test(title)) return null;
  const m = title.match(ACCEPT_PREFIX);
  if (!m) return null;
  let show = m[2].trim();
  // Multi-show roundup inside a single post ("A, B and C") — reject; we can't
  // attribute one review to one show reliably.
  if (/\breviews:\s/i.test(title)) return null;
  // Strip trailing venue/company/qualifier. The bracket strip is anchored to a
  // TRAILING group only — stripping from the first "(" anywhere would corrupt
  // titles like "(This Is Not A) Happy Room" into an empty string (silent drop).
  const beforeVenue = show.replace(/\s+(?:at|by|@)\s+.*$/i, '').trim();
  show = beforeVenue
    .replace(/\s*[([][^)\]]*[)\]]\s*$/, '')
    .replace(/\s+[-–—:]\s+.*$/, '')
    .trim();
  if (!show || show.length < 2) return null;
  // "Pride and Prejudice* (*sort of) at Richmond Theatre": a bracket before the theatre can be part of the title.
  return beforeVenue !== show ? { showTitle: show, fullTitle: beforeVenue } : { showTitle: show };
}

// An online, cinema or home showing is not the stage run, whatever theatre the post adds.
const NOT_IN_PERSON = /\b(?:online|stream(?:ed|ing)?|digital|releasing|screening|cinema|encore|live in hd|nt live|theatre live|dvd|bbc|tv|zoom|at home)\b/i;
const SCREENING_PREFIX = /^(?:nt|national theat(?:re|er)|royal opera|rsc|met(?: opera)?)?\s*(?:live|encore|screening|dvd|cinema)\b[^:]*:/i;

/**
 * The older title style, used until late 2023: "Dreamgirls (Savoy)" or "Review: Lava (Bush Theatre)". Nothing in it
 * says "stage review", so the caller must also match the theatre and the dates (`strict`). Null for anything else.
 */
function parsePlainPost(rawTitle) {
  const m = cleanTitleText(rawTitle).match(/^(?:review:\s*)?(.+)\s\(([^()]+)\)$/i);
  if (!m || NOT_IN_PERSON.test(m[2]) || SCREENING_PREFIX.test(m[1]) || /^[a-z@ ]*\b(?:reviews?|previews?|interview|project|festival|focus)\s*:/i.test(m[1])) return null;
  return { showTitle: m[1].trim(), strict: true };
}

/** The theatre a post title names: "... at Richmond Theatre", or a closing "(Richmond Theatre)"; '' when neither. */
function postVenue(rawTitle) {
  const title = cleanTitleText(rawTitle);
  const m = title.match(/\s(?:at|@)\s+(.+)$/i) || title.match(/[([]([^)\]]+)[)\]]\s*$/);
  return m ? m[1].trim() : '';
}

function meaningfulWords(title) {
  return [...new Set(normalizeTitle(title).split(' ').filter((w) => w.length > 2 && !GENERIC_WORDS.has(w)))];
}

function hasWholeWord(haystackNorm, word) {
  return new RegExp(`(?:^| )${word}(?: |$)`).test(haystackNorm);
}

/**
 * Score how well a parsed show title matches a candidate shows.json title.
 * Returns { matched, confidence }. Mirrors the conservative thresholds used by
 * the WET/TR aggregator matchers: multi-word needs ≥60% of meaningful words
 * (min 2) as whole words; 1–2 word titles need all words present.
 */
function titleMatch(showTitle, candidateTitle) {
  const words = meaningfulWords(showTitle);
  const candNorm = normalizeTitle(candidateTitle);
  if (words.length === 0) {
    const whole = normalizeTitle(showTitle);
    return { matched: !!whole && hasWholeWord(candNorm, whole), confidence: 0.4 };
  }
  const matched = words.filter((w) => hasWholeWord(candNorm, w));
  const threshold = words.length <= 2 ? words.length : Math.max(2, Math.ceil(words.length * 0.6));
  // Symmetry guard: every meaningful word the candidate carries that the post did
  // NOT match must be a format/subtitle word (ALLOWED_EXTRA). Otherwise the
  // candidate names a distinct production ("Back to the Future" vs "I'll Be
  // Back"; "Company of Angels" vs "Company"). Matched post-words are whole-word
  // hits, so the candidate's unmatched meaningful words are the residual.
  const matchedSet = new Set(matched);
  const candExtras = meaningfulWords(candidateTitle).filter((w) => !matchedSet.has(w) && !hasWholeWord(normalizeTitle(showTitle), w));
  const extrasOk = candExtras.every((w) => ALLOWED_EXTRA.has(w));
  const ok = matched.length >= threshold && extrasOk;
  return { matched: ok, confidence: ok ? matched.length / words.length : 0 };
}

const DAY = 86400000;
const NATIONAL_STAGES = /^(?:olivier|lyttelton|dorfman|cottesloe)\b/i;
const VENUE_FILLER = new Set(['theatre', 'theater', 'theatres', 'london', 'tour', 'ireland']);

/** True when the post date falls inside the show's run (two weeks before opening to a month after closing). */
function runCovers(show, date) {
  const t = Date.parse(date || ''), open = Date.parse(show.previewsStartDate || show.openingDate || '');
  if (Number.isNaN(t) || Number.isNaN(open)) return false;
  const close = Date.parse(show.closingDate || '');
  return t >= open - 14 * DAY && (Number.isNaN(close) || t <= close + 30 * DAY);
}

/** True when the show first plays over two months after the post, or closed over three months before it. */
function notOnStage(show, date) {
  const t = Date.parse(date || '');
  // No opening date yet: the year in the id is all there is to go by.
  if (!show.previewsStartDate && !show.openingDate) return Number((String(show.id).match(/-(\d{4})$/) || [])[1]) > new Date(t).getUTCFullYear();
  return Date.parse(show.previewsStartDate || show.openingDate || '') > t + 60 * DAY || Date.parse(show.closingDate || '') < t - 90 * DAY;
}

/**
 * How well the theatre a post names fits a show's venue: 1 same name, 0.5 one name inside the other ("Southwark
 * Playhouse Borough"), 0 a different house, null when
 * the post names none. One shared word is not enough: the Palace is not the Victoria Palace,
 * Chichester Festival Theatre is not Pitlochry's, and the Bristol Old Vic is not the Old Vic.
 */
function venueFit(named, venue) {
  const words = (v) => meaningfulWords(v).filter((w) => !VENUE_FILLER.has(w));
  const a = words(named);
  if (!a.length) return null; // "(London)" names no house
  const fit = (v) => {
    if (NATIONAL_STAGES.test(v) && a.includes('national') && a.every((w) => w === 'national' || NATIONAL_STAGES.test(w))) return 1; // our rows name the stage, posts the building
    const b = words(v);
    if (!b.length) return 0;
    const [short, long] = a.length <= b.length ? [a, b] : [b, a];
    if (!short.every((w) => long.includes(w))) return 0;
    return short.length === long.length ? 1 : 0.5;
  };
  return Math.max(fit(venue), fit(String(venue).split(',')[0]));
}

/**
 * Match a parsed post to the best show in `shows`. Only UK productions count: West End, Off-West End, and UK
 * tours and named regional houses whose dates cover the post (BRO-10335: those were never considered, so a tour with no
 * London run of the same title lost every LouReviews review). That is what keeps out same-title Broadway rows
 * (Company 1993, Saint Joan 1977).
 *
 * Between equal titles, a run that covers the post date beats one that doesn't; between two that do, the
 * London run wins unless the post names a theatre that isn't the London run's.
 *
 * @param {string} showTitle  parsed show title from parseReviewPost
 * @param {Array<{id,title,category,venue,openingDate,closingDate}>} shows
 * @param {{date?: string, venue?: string, fullTitle?: string, strict?: boolean}} [opts] post date, the theatre its title names (postVenue), and
 *   parseReviewPost's fullTitle; strict (parsePlainPost) also requires the named theatre and the dates to fit
 * @returns {{ showId, confidence } | null}
 */
function matchPostToShow(showTitle, shows, opts = {}) {
  let best = null;
  const metro = opts.venue ? resolveMetroInfo(opts.venue) : null;
  const outsideLondon = Boolean(metro && metro.country === 'UK');
  for (const s of shows) {
    const london = s.category === 'west-end' || s.category === 'off-west-end';
    if (!london && !(s.category === 'regional' && isUkRegionalVenue(s.venue))) continue;
    const covers = runCovers(s, opts.date);
    if (notOnStage(s, opts.date)) continue;
    // A closing bracket can be the show's own title ("Pride and Prejudice* (*sort of)"), not a theatre.
    const named = opts.venue && !normalizeTitle(s.title).includes(normalizeTitle(opts.venue));
    const fit = named && s.venue ? venueFit(opts.venue, s.venue) : null;
    // A tour plays many theatres, so its dates are enough; a run at one regional house needs that house in the post.
    if (opts.strict && !(covers && fit)) continue;
    if (london && fit === 0 && !covers) continue; // neither the dates nor the theatre agree
    if (!london && !(covers && (isUkTourVenue(s.venue) || fit))) continue;
    const full = opts.fullTitle ? titleMatch(opts.fullTitle, s.title || '') : null;
    const r = full && full.matched ? full : titleMatch(showTitle, s.title || '');
    if (!r.matched) continue;
    // A tour's stored venue is only its first stop, so another theatre in the post says nothing against it. A post
    // naming a house in another UK city ("Bristol Old Vic") does count against a London run.
    const house = !london ? Math.max(fit || 0, 0.25) : (fit === null ? 0.5 : (outsideLondon ? 0 : fit));
    const rank = [r.confidence, covers ? 1 : 0, house, london ? 1 : 0];
    const d = best ? rank.map((v, k) => v - best.rank[k]).find((v) => v !== 0) || 0 : 1;
    if (d > 0) best = { showId: s.id, confidence: r.confidence, rank };
  }
  return best ? { showId: best.showId, confidence: best.confidence } : null;
}

/**
 * Every LouReviews url already on disk, under ANY show. The writer can re-route
 * a post to a cross-market or tour sibling, so the file never lands under the
 * show matchPostToShow picked and the per-show exists check below never passes:
 * without this the post was re-fetched on every poll (BRO-5261 retro of BRO-2926).
 * @param {string} reviewTextsDir data/review-texts
 * @returns {Set<string>} poller-blocklist normalizeUrl keys
 */
function loureviewsUrlsOnDisk(reviewTextsDir) {
  const urls = new Set();
  let shows = [];
  try { shows = fs.readdirSync(reviewTextsDir); } catch { return urls; }
  for (const s of shows) {
    if (s.startsWith('_') || s.startsWith('.')) continue;
    let files = [];
    try { files = fs.readdirSync(path.join(reviewTextsDir, s)); } catch { continue; }
    for (const f of files) {
      if (!f.startsWith('loureviews--') || !f.endsWith('.json')) continue;
      try {
        const u = JSON.parse(fs.readFileSync(path.join(reviewTextsDir, s, f), 'utf8')).url;
        if (u) urls.add(normalizeUrl(u));
      } catch { /* unreadable file: the per-show check still applies */ }
    }
  }
  return urls;
}

module.exports = { parseReviewPost, parsePlainPost, postVenue, matchPostToShow, titleMatch, normalizeTitle, decodeEntities: cleanTitleText, loureviewsUrlsOnDisk };
