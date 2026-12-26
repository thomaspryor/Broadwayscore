'use strict';
// venue-write-guard-ok: venue is copied into in-memory comparison records for the return-engagement check (BRO-7080); nothing here writes shows.json.

const { isBroadwayCategory } = require('./venue-classification');
const { foldDiacritics } = require('./title-match');
const { canonicalVenue, sameVenueOrRoom } = require('./show-duplicate-detection');

// Full normalized title (no subtitle stripping) to avoid false positives —
// e.g. "Seagull: True Story" should NOT match "The Seagull". foldDiacritics
// BEFORE the [^a-z0-9' ] strip — otherwise an accented title (e.g. "Amélie")
// loses its accented letters entirely instead of folding to ASCII, so it can
// never cross-reference against an unaccented shows.json entry (or vice
// versa) — same class of bug documented across every other title matcher in
// this codebase (tests/unit/sibling-matchers-diacritics.test.mjs).
function normalizeRevivalTitle(t) {
  return foldDiacritics(t || '').toLowerCase()
    .replace(/^(the|a|an)\s+/i, '')
    .replace(/['\u2018\u2019]/g, "'")
    .replace(/[^a-z0-9' ]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// normalized title -> array of { type, id, category, title }. Keeps every
// same-title entry, not just the first seen — a title can legitimately exist
// in more than one market (e.g. a West End original + an unrelated same-name
// Broadway show), and picking only the first meant a same-market prior
// production could be shadowed by an earlier cross-market one and misread as
// a transfer instead of a revival (ship-check finding, ties to BRO-2023's own
// "wrong direction" theme).
function buildExistingTitleMap(shows) {
  const map = new Map();
  for (const s of shows) {
    const norm = normalizeRevivalTitle(s.title);
    if (norm.length < 4) continue; // skip very short titles to avoid false matches (art, bug, etc.)
    if (!map.has(norm)) map.set(norm, []);
    map.get(norm).push({
      type: s.type, id: s.id, category: s.category, title: s.title, creativeTeam: s.creativeTeam,
      venue: s.venue, previewsStartDate: s.previewsStartDate, openingDate: s.openingDate,
      revivalVerifiedNot: s.revivalVerifiedNot, isTour: !!s.tourOf || s.category === 'tour' || s.market === 'tour',
      isClassified: typeof s.isRevival === 'boolean' || s.revivalVerifiedNot === true,
      isRevival: s.isRevival === true || (Array.isArray(s.tags) && s.tags.includes('revival')),
    });
  }
  return map;
}

// Broadway is stored 3 ways in shows.json (absent key / null / 'broadway'
// string, per isBroadwayCategory's own doc comment) — fold through that
// predicate so a legacy null-category entry compares equal to an explicit
// 'broadway' one instead of being misread as cross-market.
function normMarket(cat) {
  return isBroadwayCategory({ category: cat }) ? 'broadway' : cat;
}

// Among same-titled candidates (excluding the show itself), prefer a
// same-market one — that's the one that actually proves a revival.
function pickBestMatch(candidates, show) {
  if (!candidates || !candidates.length) return null;
  const others = candidates.filter(c => c.id !== show.id);
  if (!others.length) return null;
  const showMarket = normMarket(show.category);
  return others.find(c => normMarket(c.category) === showMarket) || others[0];
}

// Score credits (music, lyrics) and play-author credits only. "Book" is left
// out on purpose: revivals often get a new book writer (The Last Ship 2026
// has Joe DiPietro where 2014 had Logan/Yorkey) while the score stays. Music
// direction, orchestration and arranging are not authorship.
const SCORE_ROLE = /\b(music|lyrics?|lyricist|composer)\b/i;
// Removed from a role string before matching, so "Music & Lyrics, Music Director"
// still counts as a score credit while "Music Direction" alone does not.
const NOT_AUTHORSHIP = /\b(?:music(?:al)? (?:direction|director|supervision|supervisor|arrangements?|arranger)|orchestrations?|orchestrator|arrangements?|conductor|co-?director|director)\b/gi;
const BOOK_ROLE = /\bbook\b/i;
const PLAY_ROLE = /^(?!.*\bbook\b).*\b(playwright|written by|writer|author)\b/i; // "Book Writer" is a book credit

function creditNames(creativeTeam, roleRe) {
  const out = new Set();
  for (const c of Array.isArray(creativeTeam) ? creativeTeam : []) {
    const role = String((c && c.role) || '').replace(NOT_AUTHORSHIP, ' ');
    if (!c || !c.name || !roleRe.test(role)) continue;
    // IBDB packs credits as "A and B" / "A, B"
    for (const part of String(c.name).split(/\s*(?:,|&|\band\b)\s*/i)) {
      const n = foldDiacritics(part).toLowerCase().replace(/[^a-z ]/g, '').replace(/\s+/g, ' ').trim();
      // Surname only: the same author is credited as "G. B. Shaw", "Bernard
      // Shaw" and "George Bernard Shaw" across IBDB, Playbill and listings.
      // ue/oe/ae collapse so "Dürrenmatt" (folds to durrenmatt) equals "Duerrenmatt".
      const surname = n.split(' ').pop().replace(/([aou])e/g, '$1');
      if (surname && surname.length > 2) out.add(surname);
    }
  }
  return out;
}

/**
 * True only when both records carry a core authorship credit (music/lyrics or
 * a play's author) and NO author-ish credit of any kind (book included) is
 * shared. A shared name anywhere means the same work (noisy roles such as a
 * book writer filed as "Composer" still match); a revised book alone, or a
 * side with no credits yet, is never a conflict. Same-title different-authors
 * is two unrelated works, not a revival.
 */
function writersConflict(a, b) {
  const coreA = new Set([...creditNames(a, SCORE_ROLE), ...creditNames(a, PLAY_ROLE)]);
  const coreB = new Set([...creditNames(b, SCORE_ROLE), ...creditNames(b, PLAY_ROLE)]);
  if (!coreA.size || !coreB.size) return false;
  const allA = new Set([...coreA, ...creditNames(a, BOOK_ROLE)]);
  const allB = new Set([...coreB, ...creditNames(b, BOOK_ROLE)]);
  for (const n of allA) if (allB.has(n)) return false;
  return true;
}

// Listings and press copy call a never-before-seen work "a new musical" /
// "world premiere". Revival copy says "revival" or "new production", so an
// explicit new-work phrase without the word "revival" is evidence against a
// title-only revival match.
const NEW_WORK_PHRASE = /\b(?:new (?:original )?(?:musical|play|comedy|drama|opera|rock musical|indie pop musical)|world[- ]premiere|brand[- ]new (?:musical|play))(?![-\w])/i;

function describesNewWork(show) {
  const text = [show && show.description, show && show.synopsis].filter(Boolean).join(' ');
  return NEW_WORK_PHRASE.test(text) && !/\brevival\b/i.test(text);
}

/**
 * Single decision for the IBDB prior-production checks (discover Stage 3 and
 * the detect-revivals-ibdb backfill): an IBDB title match counts as a revival
 * unless the show's own copy says it is a new work. Discovery rows have no
 * creative team yet, so authors cannot be compared on this path.
 */
function shouldAcceptIbdbRevival(result, show) {
  return !!(result && result.isRevival) && !describesNewWork(show);
}

/**
 * BRO-9364: discover Stage 3 decides on an IBDB title match before the show has
 * a synopsis, and ibdbRevivalChecked stops any recheck. When the copy that
 * arrives later says "new musical" / "world premiere", shouldAcceptIbdbRevival
 * would have refused the match (Wild Rose 2026, a new musical, flagged from the
 * unrelated 1926 Broadway "The Wild Rose"). Clears that flag in place.
 * Only title-only matches: a row with revivalSourceUrl has independent proof.
 * Returns true when it changed the show.
 */
const NEW_WORK_COPY_SOURCE = 'new-work-copy';
const RETURNING_WORK_PHRASE = /\b(?:new production|returns?|returning|back by popular|revisit(?:s|ed)?|anniversary|new translation|first (?:new york|broadway|london) (?:revival|production since))\b/i;
function clearNewWorkIbdbRevival(show, today = new Date().toISOString().slice(0, 10)) {
  if (!show || show.isRevival !== true || show.revivalSource !== 'ibdb') return false;
  if (show.revivalSourceUrl) return false;
  if (!describesNewWork(show)) return false;
  // A premiere named in the copy of a work that is coming back ("had its world
  // premiere in 1980 and returns in a new production") is not a new work.
  const text = [show.description, show.synopsis].filter(Boolean).join(' ');
  if (RETURNING_WORK_PHRASE.test(text)) return false;
  show.isRevival = false;
  show.revivalVerifiedNot = true; // same mark the data-edit route sets (data-edit-action.js)
  show.revivalSource = NEW_WORK_COPY_SOURCE;
  show.isRevivalNote = `IBDB title-only revival match cleared ${today}: the show's own copy describes a new work (BRO-9364)`;
  require('./revival-tags').syncRevivalTags(show);
  return true;
}

// BRO-7080 (class of BRO-4436): a same-title row in the same market at the
// same house that started within the last ~12 months is the SAME production
// coming back (Degenerates at Playwrights Horizons, Sep-Nov 2026 then
// Dec 2026-Jan 2027), not a revival of it; it inherits the earlier run's own
// isRevival. "Company/Room" venues compare at the
// building too ("Playwrights Horizons/Peter Jay Sharp Theater" vs
// "Playwrights Horizons"). Undated sides stay revivals (no evidence).
const RETURN_ENGAGEMENT_MAX_DAYS = 366;
function venueKeys(v) {
  const full = canonicalVenue({ venue: v });
  const building = canonicalVenue({ venue: String(v || '').split('/')[0] });
  return [full, building].filter(Boolean);
}
function sameHouseForReturn(a, b) {
  const ka = venueKeys(a);
  const kb = venueKeys(b);
  return ka.some(x => kb.some(y => sameVenueOrRoom(x, y)));
}
function isReturnEngagement(show, earlier) {
  if (!earlier || normMarket(earlier.category) !== normMarket(show.category)) return false;
  if (!sameHouseForReturn(show.venue, earlier.venue)) return false;
  const a = toTime(startOf(earlier));
  const b = toTime(startOf(show));
  if (Number.isNaN(a) || Number.isNaN(b) || a > b) return false;
  return (b - a) / 86400000 <= RETURN_ENGAGEMENT_MAX_DAYS;
}

// When a run started, for every revival rule (gaps, order, return runs).
// First parseable of openingDate / previewsStartDate: a junk openingDate
// ("TBA") must not hide a real previews date.
function toTime(d) {
  if (!d || typeof d !== 'string') return NaN;
  return Date.parse(d.length === 10 ? `${d}T00:00:00Z` : d);
}
function startOf(s) {
  if (!s) return null;
  for (const d of [s.openingDate, s.previewsStartDate]) if (!Number.isNaN(toTime(d))) return d;
  return null;
}

const MIN_GAP_YEARS = 3;
const YEAR_MS = 365.25 * 24 * 3600 * 1000; // display only: decide with isOldRun

// MIN_GAP_YEARS by the calendar. Milliseconds over 365.25 put exactly three
// years without a leap day (2024-03-01 to 2027-03-01) just under 3.
function isOldRun(startMs, targetMs) {
  const d = new Date(startMs);
  d.setUTCFullYear(d.getUTCFullYear() + MIN_GAP_YEARS);
  return d.getTime() <= targetMs;
}

// Someone recorded this run as not a revival. An unset flag (older rows) says
// nothing; buildExistingTitleMap keeps that difference in isClassified.
const isKnownOriginal = s => s.revivalVerifiedNot === true || (s.isRevival === false && s.isClassified !== false);

/**
 * What a title's production history proves about a new production (BRO-7354).
 * The ONE rule discovery (detectRevivalByTitleCrossReference), every guarded
 * save (revival-title-gap.js) and the revival-unverified sweep share: when
 * they each had their own, discovery called a short-gap transfer a revival
 * (John Proctor, Royal Court 2026 -> Wyndham's 2027) and the sweep carded a
 * return run discovery had already ruled on (Degenerates, Goodman's Carol).
 *
 * Checked first: when a person ruled the latest run (under MIN_GAP_YEARS ago)
 * "not a revival", nothing older overrules that. This may be it moving on.
 *
 * Callers pass siblings already stripped of tours and different-writer works,
 * and handle a same-house return (isReturnEngagement) first.
 *  1. earlier-revival: an earlier sibling is itself a revival.
 *  2. long-gap: the work was staged here MIN_GAP_YEARS+ ago. ANY such sibling
 *     counts, not only the latest: Hamlet 2010, 2025, 2026 is a revival.
 *  3. earlier-revival-elsewhere: this market has an earlier run, but a recent
 *     one nobody classified, and an earlier production in another market is a
 *     revival, so the work is old (Twelfth Night at Kew 2026 after the
 *     unclassified Orange Tree 2024 run). A recent run recorded as not a
 *     revival wins over this: the new one is that production moving on. With
 *     no earlier run here at all the rule does not apply: a match only in
 *     another market is a transfer, not a revival (BRO-2023).
 * No verdict, for a person (UNDECIDED_REASONS):
 *  'undated-sibling' an earlier run may exist but has no date.
 *  'undated-target'  the new run has no date and every sibling is still to
 *                    come, so which one is first is unknown.
 * Otherwise 'short-gap': the only earlier run is recent. That is mostly a transfer, extension or return: 18 of 22 past human calls
 * (2026-12-22) were "not a revival".
 *
 * @param {{targetMs: number, targetUndated?: boolean, siblings: Object[], elsewhere?: Object[]}} o
 *   targetMs is today when targetUndated
 * @returns {{revival: true, rule: string, prior: Object, gapYears: number} | {revival: false, reason: string}}
 */
const UNDECIDED_REASONS = new Set(['undated-sibling', 'undated-target']);
function titleHistoryVerdict({ targetMs, targetUndated = false, siblings, elsewhere = [] }) {
  const at = s => toTime(startOf(s));
  const byRecent = (a, b) => at(b) - at(a);
  const yes = (rule, prior) => ({ revival: true, rule, prior, gapYears: Math.round(((targetMs - at(prior)) / YEAR_MS) * 10) / 10 });

  const earlier = siblings.filter(s => at(s) < targetMs).sort(byRecent); // NaN compares false
  if (earlier.length && !isOldRun(at(earlier[0]), targetMs) && earlier[0].revivalVerifiedNot === true) return { revival: false, reason: 'short-gap' };
  const earlierRevival = earlier.find(s => s.isRevival === true);
  if (earlierRevival) return yes('earlier-revival', earlierRevival);

  const undated = siblings.some(s => Number.isNaN(at(s)));
  if (!earlier.length) {
    if (undated) return { revival: false, reason: 'undated-sibling' };
    return { revival: false, reason: targetUndated && siblings.length ? 'undated-target' : 'no-earlier-sibling' };
  }
  const old = earlier.find(s => isOldRun(at(s), targetMs));
  if (old) return yes('long-gap', old);

  const other = isKnownOriginal(earlier[0]) ? null
    : elsewhere.filter(s => s.isRevival === true && at(s) < targetMs).sort(byRecent)[0];
  if (other) return yes('earlier-revival-elsewhere', other);
  return { revival: false, reason: undated ? 'undated-sibling' : 'short-gap' };
}

// titleHistoryVerdict over buildExistingTitleMap candidates. Regional rows are
// independent companies (BRO-7336): they never prove another market's history.
function historyOf(show, candidates) {
  const ownMs = toTime(startOf(show));
  const here = c => normMarket(c.category) === normMarket(show.category);
  const others = candidates.filter(c => c.id !== show.id);
  return titleHistoryVerdict({
    targetMs: Number.isNaN(ownMs) ? Date.now() : ownMs,
    targetUndated: Number.isNaN(ownMs),
    siblings: others.filter(here),
    elsewhere: show.category === 'regional' ? [] : others.filter(c => !here(c) && c.category !== 'regional'),
  });
}

/**
 * Cross-reference a newly discovered show's title against existing shows.json
 * entries (BRO-2023). A same-title match in a DIFFERENT market (e.g. a West
 * End production transferring to Broadway, like Inter Alia 2026) is a
 * transfer, not a revival — only a same-market match is real revival
 * evidence. (Inter Alia Broadway shipped isRevival:true 2026-08-14 solely
 * because the West End "Inter Alia" entry already existed in shows.json.)
 *
 * Broadway is stored 3 ways in shows.json (absent key / null / 'broadway'
 * string, per isBroadwayCategory's own doc comment) — compare via that
 * predicate rather than raw === so a match against a null/'broadway' legacy
 * entry isn't wrongly treated as cross-market.
 */
function detectRevivalByTitleCrossReference(show, existingTitleMap) {
  const lookup = (key, bylineAuthor = null) => {
    const others = (existingTitleMap.get(key) || []).filter(c => c.id !== show.id && !c.isTour);
    // A title match alone cannot tell a revival from an unrelated work that
    // shares the name. Candidates whose authors differ are dropped one by one,
    // so a genuine earlier production is still found behind an unrelated one.
    const compatible = others.filter(c => !writersConflict(show.creativeTeam, c.creativeTeam) &&
      (!bylineAuthor || !writersConflict([{ name: bylineAuthor, role: 'writer' }], c.creativeTeam)));
    const returnOf = compatible.filter(c => isReturnEngagement(show, c))
      .sort((a, b) => toTime(startOf(b)) - toTime(startOf(a)))[0] || null; // the latest run it follows
    return { match: returnOf || pickBestMatch(compatible, show), returnOf, compatible, collided: others.length > 0 && compatible.length === 0, first: others[0] || null };
  };
  const none = { isRevival: false, detectedType: null, confidence: null, match: null, isTransfer: false };

  const fullKey = normalizeRevivalTitle(show.title);
  let { match, returnOf, compatible, collided, first } = lookup(fullKey);
  if (!match && !collided) {
    // TodayTix can append an unpunctuated genre and author to the title.
    // Treat the byline as an author credit when checking for title collisions.
    const byline = show.title.match(/^(.*?)\s+an?\s+(?:comedy|play|musical|drama|opera|operetta|thriller|farce|tragedy)\s+by\s+([\p{L}.'’\-]+(?:\s+[\p{L}.'’\-]+){1,3})\s*$/iu);
    if (byline && normalizeRevivalTitle(byline[1]).length >= 5) {
      ({ match, returnOf, compatible, collided, first } = lookup(normalizeRevivalTitle(byline[1]), byline[2]));
    }
  }
  if (!match && !collided) {
    // Try base title (before colon, dash, or parens) — only if 5+ chars to avoid false positives
    const base = show.title.replace(/\s*[:(\-–—].*/g, '').trim();
    const normBase = normalizeRevivalTitle(base);
    if (normBase.length >= 5 && normBase !== fullKey) {
      ({ match, returnOf, compatible, collided, first } = lookup(normBase));
    }
  }
  if (!match && !collided) return none;

  // Different authors, or the show's own copy says "new musical" / "world premiere".
  if (collided || describesNewWork(show)) {
    const m = match || first;
    return { ...none, match: m, isTransfer: normMarket(m.category) !== normMarket(show.category), rejected: 'title-collision' };
  }

  // A return run carries the earlier run's own status: a new play coming back
  // stays new, a returning revival (the Met's La Boheme, season after season)
  // stays a revival.
  if (returnOf) {
    // An earlier run nobody classified is judged by its own history (same as revival-title-gap.js).
    if (returnOf.isRevival || (!returnOf.isClassified && historyOf(returnOf, compatible).revival)) {
      return { isRevival: true, detectedType: returnOf.type || null, confidence: 'high', match: returnOf, isTransfer: false, returnEngagement: true };
    }
    return { ...none, match: returnOf, rejected: 'return-engagement', returnEngagement: true };
  }

  const sameMarket = normMarket(match.category) === normMarket(show.category);
  if (sameMarket) {
    // A recent original run is no proof of a revival: usually it is moving
    // house. Left undecided for Playbill/IBDB (discover Stages 2 and 3).
    // So are missing dates: the sweep keeps those open for a person.
    const history = historyOf(show, compatible);
    if (!history.revival) return { ...none, match, rejected: history.reason };
    if (normMarket(history.prior.category) === normMarket(show.category)) match = history.prior;
    return { isRevival: true, detectedType: match.type || null, confidence: 'high', match, isTransfer: false };
  }
  return { isRevival: false, detectedType: null, confidence: null, match, isTransfer: true };
}

module.exports = { titleHistoryVerdict, UNDECIDED_REASONS, startOf, toTime, MIN_GAP_YEARS, YEAR_MS, isReturnEngagement, normalizeRevivalTitle, buildExistingTitleMap, detectRevivalByTitleCrossReference, writersConflict, describesNewWork, shouldAcceptIbdbRevival, clearNewWorkIbdbRevival, NEW_WORK_COPY_SOURCE };
