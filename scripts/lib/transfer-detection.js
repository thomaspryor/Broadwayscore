'use strict';
// venue-write-guard-ok: detectLondonTransferPairs copies an EXISTING row's venue into a priorRuns suggestion; settle-transfers.js writes it only after the director rule or a model vote (BRO-9550).

/**
 * Regional→Broadway transfer detection (pure, no IO — CLAUDE.md §15).
 *
 * A tracked regional tryout (category:'regional') whose title matches a
 * Broadway show that opened AFTER the tryout is (almost certainly) that
 * show's Broadway transfer. Detecting the pair automatically means the
 * cross-links + tryout-score line (transferOf/transferredTo, 2026-07-11)
 * appear without anyone watching announcements.
 *
 * Safety posture:
 *  - Date direction: the Broadway opening (or previews start) must be AFTER
 *    the regional opening. A regional staging of an old Broadway title
 *    (someone revives "Rent" at the Goodman) points backwards in time and is
 *    NEVER linked.
 *  - Ambiguity: two candidate Broadway productions (revival + original both
 *    post-dating the tryout) → no pair; settle-transfers.js decides it
 *    (director rule, else a model vote, scripts/lib/transfer-vote.js). A
 *    candidate the regional lists in distinctFrom is never offered again.
 *  - One regional per Broadway show (BRO-6725): when several regionals of one
 *    title claim the same Broadway show, only the most recent keeps the link;
 *    the older ones are reported (claimedBy) and are not written.
 *  - Idempotent: shows already carrying transferredTo / transferOf are
 *    skipped on their respective sides.
 *
 * Driver: scripts/detect-regional-transfers.js (applies pairs + emails).
 *
 * London transfers / return engagements (BRO-4204 S5-T5) — see
 * detectLondonTransferPairs below. The detector writes nothing for those;
 * settle-transfers.js decides each one (BRO-9550) and writes a priorRuns
 * entry (inheritReviews:false) or distinctFrom. A Broadway <-> West End
 * transfer can instead carry transferOf/transferredTo (BRO-6400,
 * scripts/lib/transfer-link-rules.js).
 */

const { normalizeTitle, titleTokens, jaccard } = require('./title-match');
const { isBroadwayCategory, isLondonMarket } = require('./venue-classification');
// deduplication.js requires venue-classification, title-match, text-cleaning,
// show-duplicate-detection and market-slug — none of them require this
// module, so there is no cycle.
const {
  normalizeTitle: dedupNormalizeTitle,
  venuesMatch,
  isCrossLinked,
  NEW_PRODUCTION_VENUE_GAP_DAYS,
} = require('./deduplication');

const TITLE_JACCARD_THRESHOLD = 0.8; // matches the OB promoter dedup threshold

// A same-title London row at another house starting within this many days
// of the earlier row's close is that row's transfer/return. Shares the S5-T1
// threshold: deduplication.js treats a same-title row at a different venue
// 120+ days on as a new production; this is the matching "and here is which
// production it continues" side of the same line.
const LONDON_TRANSFER_WINDOW_DAYS = NEW_PRODUCTION_VENUE_GAP_DAYS;
const DAY_MS = 24 * 60 * 60 * 1000;

function _titleMatches(a, b) {
  if (!a || !b) return false;
  const na = normalizeTitle(a);
  const nb = normalizeTitle(b);
  if (na === nb) return true;
  const ta = titleTokens(a);
  const tb = titleTokens(b);
  if (ta.size === 0 || tb.size === 0) return false;
  return jaccard(ta, tb) >= TITLE_JACCARD_THRESHOLD;
}

function _dateOf(show) {
  const d = show.openingDate || show.previewsStartDate || null;
  const t = d ? new Date(d).getTime() : NaN;
  return Number.isNaN(t) ? null : t;
}

/**
 * @param {Array<Object>} shows - full shows.json array
 * @returns {Array<{regionalId: string, broadwayId: string|null, candidateIds: string[], claimedBy?: string, reason: string}>}
 */
function detectTransferPairs(shows) {
  const list = Array.isArray(shows) ? shows : [];
  const regionals = list.filter(s => s && s.category === 'regional' && !s.transferredTo);
  // "Broadway" = default-market shows (category absent or 'broadway').
  const broadway = list.filter(s => s && isBroadwayCategory(s) && !s.transferOf);

  const pairs = [];
  for (const r of regionals) {
    const rDate = _dateOf(r);
    if (!rDate) continue; // no date anchor — direction check impossible, skip
    const candidates = broadway.filter(b => {
      if (!_titleMatches(r.title, b.title)) return false;
      if (isCrossLinked(r, b)) return false; // distinctFrom: settled as another production
      const bDate = _dateOf(b);
      return bDate !== null && bDate > rDate;
    });
    const candidateIds = candidates.map(c => c.id);
    if (candidates.length !== 1) {
      if (candidates.length > 1) {
        pairs.push({ regionalId: r.id, broadwayId: null, candidateIds, reason: `ambiguous: ${candidateIds.join(', ')}` });
      }
      continue;
    }
    pairs.push({ regionalId: r.id, broadwayId: candidates[0].id, candidateIds, reason: 'title match, Broadway opening postdates tryout' });
  }
  return _enforceOneRegionalPerBroadway(pairs, list);
}

// transferOf is single-valued, so a Broadway show can be the transfer of only
// ONE regional. Two regional runs of the same title (ragtime-regional-2021 and
// -2023 → ragtime-2025) used to both claim it; the second write overwrote
// transferOf and validate-data.js then failed "transferredTo ... is not
// reciprocated" for the first (BRO-6725, update-show-status commit gate).
// Keep the most recent regional (closest tryout); the rest are reported with
// claimedBy and left unlinked (that is the decision, not a question).
function _enforceOneRegionalPerBroadway(pairs, list) {
  const byId = new Map(list.filter(Boolean).map(s => [s.id, s]));
  const claims = new Map();
  for (const p of pairs) {
    if (!p.broadwayId) continue;
    if (!claims.has(p.broadwayId)) claims.set(p.broadwayId, []);
    claims.get(p.broadwayId).push(p);
  }
  for (const [broadwayId, group] of claims) {
    if (group.length < 2) continue;
    const ranked = [...group].sort((a, b) => {
      const da = _dateOf(byId.get(a.regionalId));
      const db = _dateOf(byId.get(b.regionalId));
      if (da !== db) return da < db ? 1 : -1; // latest first
      return a.regionalId < b.regionalId ? -1 : 1;
    });
    const winner = ranked[0];
    for (const loser of ranked.slice(1)) {
      loser.broadwayId = null;
      loser.claimedBy = winner.regionalId;
      loser.reason = `${broadwayId} is linked to the more recent tryout ${winner.regionalId}`;
    }
  }
  return pairs;
}

// London titles: the regional matcher's title-match.js rule, OR
// deduplication.js's normalizeTitle equality, which strips a trailing
// " - <venue tag>" ("Pride - Bridge Theatre" ≡ "Pride"). Discovery mints
// venue-tagged titles for a same-title second London row precisely because
// the bare title already exists, so the regional rule alone misses every
// transfer this detector is for. The extra looseness is acceptable here
// because the output is a suggestion, never a write.
function _londonTitleMatches(a, b) {
  if (!a || !b) return false;
  if (_titleMatches(a, b)) return true;
  const na = dedupNormalizeTitle(a);
  return na.length >= 3 && na === dedupNormalizeTitle(b);
}

function _parseMs(value) {
  const ms = typeof value === 'string' && value ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? ms : null;
}

// Earliest start the later row carries — previews precede opening, and a
// quarantined unconfirmedStartDate is all an early-announced season has.
function _startOf(show) {
  const starts = [show.previewsStartDate, show.unconfirmedStartDate, show.openingDate]
    .map(_parseMs).filter(ms => ms !== null);
  return starts.length ? Math.min(...starts) : null;
}

/**
 * Same-title London rows (west-end / off-west-end) at DIFFERENT venues where
 * the later row starts within LONDON_TRANSFER_WINDOW_DAYS after the earlier
 * row closed: a West End transfer (Bridge → Noël Coward, Old Vic → Duke of
 * York's) or a return engagement (Dorfman → Bridge). Emits, for the LATER
 * row, the `priorRuns[]` entry that names the earlier row by id — the shape
 * src/types/show.ts's PriorRun declares and deduplication.js's isCrossLinked
 * reads — so the two rows stop reading as duplicates and the later page can
 * cite the earlier run.
 *
 * Safety posture mirrors detectTransferPairs:
 *  - Direction: the later start must be strictly AFTER the earlier close;
 *    an overlapping or earlier run is never a transfer of the other.
 *  - Window: more than LONDON_TRANSFER_WINDOW_DAYS after the close is a
 *    revival, not a transfer — no suggestion.
 *  - Venue: both venues must be present and NOT match (venuesMatch handles
 *    aliases); a same-venue pair is a return the venue itself will list,
 *    and the S5-T1 rule already keeps it from deduping.
 *  - Idempotent: a later row whose priorRuns (or transferOf/transferredTo)
 *    already names the earlier id is skipped (isCrossLinked).
 *  - Ambiguity: two earlier rows both closing inside the window before one
 *    later row → reported with earlierId null, never suggested.
 *
 * @param {Array<Object>} shows - full shows.json array
 * @returns {Array<{earlierId: string|null, laterId: string, candidateIds: string[], suggestedPriorRun: Object|null, reason: string}>}
 */
function detectLondonTransferPairs(shows) {
  const list = Array.isArray(shows) ? shows : [];
  const london = list.filter(s => s && s.id && s.title && isLondonMarket(s.category) && s.venue);

  const results = [];
  for (const later of london) {
    const laterStart = _startOf(later);
    if (laterStart === null) continue; // no start anchor — direction check impossible
    const earlierRuns = london.filter(earlier => {
      if (earlier === later || earlier.id === later.id) return false;
      const earlierClose = _parseMs(earlier.closingDate);
      if (earlierClose === null) return false;
      const gapDays = (laterStart - earlierClose) / DAY_MS;
      if (gapDays <= 0 || gapDays > LONDON_TRANSFER_WINDOW_DAYS) return false;
      if (venuesMatch(earlier.venue, later.venue)) return false;
      if (!_londonTitleMatches(earlier.title, later.title)) return false;
      return !isCrossLinked(earlier, later);
    });
    if (earlierRuns.length === 0) continue;
    if (earlierRuns.length > 1) {
      results.push({
        earlierId: null,
        laterId: later.id,
        candidateIds: earlierRuns.map(e => e.id),
        suggestedPriorRun: null,
        reason: `ambiguous: ${earlierRuns.map(e => e.id).join(', ')} all closed within ${LONDON_TRANSFER_WINDOW_DAYS}d before ${later.id} starts`,
      });
      continue;
    }
    const earlier = earlierRuns[0];
    const gapDays = Math.round((laterStart - _parseMs(earlier.closingDate)) / DAY_MS);
    const suggestedPriorRun = { id: earlier.id, venue: earlier.venue };
    if (earlier.openingDate) suggestedPriorRun.openingDate = earlier.openingDate;
    suggestedPriorRun.closingDate = earlier.closingDate;
    results.push({
      earlierId: earlier.id,
      laterId: later.id,
      candidateIds: [earlier.id],
      suggestedPriorRun,
      reason: `same title, different London venue, starts ${gapDays}d after ${earlier.id} closed`,
    });
  }
  return results;
}

// ---------------------------------------------------------------------------
// London run of a New York show (BRO-6373): the strict matcher behind the
// `london-compare` social post ("X was also reviewed in London"). Unlike the
// suggestions above, a match here is acted on automatically, so every guard
// errs toward no match. Nothing is written to shows.json and the post never
// calls it a transfer: no data field supports that claim.

const LONDON_COMPARE_MAX_YEARS = 5;
const NY_CATEGORIES = new Set(['broadway', 'off-broadway']);
const LONDON_CATEGORIES = new Set(['west-end', 'off-west-end']);
const YEAR_MS = 365.25 * DAY_MS;

// Opening date, else previews: some historical London rows carry only previews.
function _runStart(show) {
  return _parseMs(show.openingDate) ?? _parseMs(show.previewsStartDate);
}

// A classic revival (flagged by the revival audit, or linked to an original
// production) is a new staging of an old title, so a same-title row in the
// other city is as likely the old staging as this one.
function _isClassicRevival(show) {
  return show.isRevival === true || !!show.originalProductionId;
}

// Strict title equality: the shared normalizer, or deduplication.js's, which
// strips a trailing " - <venue tag>". No fuzzy (Jaccard) matching.
// The compare card (social-autopost/briefs.js orderCompare) refuses titles that differ after
// this fold, so a pair that only matches looser (Old Friends vs Stephen Sondheim's Old Friends)
// could never be posted: it is not a match here either.
const _foldTitle = t => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

function _sameTitle(a, b) {
  if (!a || !b) return false;
  if (!_foldTitle(a) || _foldTitle(a) !== _foldTitle(b)) return false;
  const na = normalizeTitle(a);
  if (na && na === normalizeTitle(b)) return true;
  const da = dedupNormalizeTitle(a);
  return da.length >= 3 && da === dedupNormalizeTitle(b);
}

// Confirmed production chains whose historical rows lack id-based priorRuns.
// Keep this evidence explicit: title and recency alone cannot identify a staging.
const LONDON_PRODUCTION_CHAINS = [
  // The Public's American premiere follows the Olivier-winning Ambassadors run.
  // https://www.todaytix.com/nyc/shows/46894-the-curious-case-of-benjamin-button
  // https://nystagereview.com/2026/10/21/the-curious-case-of-benjamin-button-new-musical-pushes-button/
  ['the-curious-case-of-benjamin-button-off-broadway-2026', 'the-curious-case-of-benjamin-button-west-end-2024'],
  // https://shubert.nyc/press/rosamund-pike-to-make-broadway-debut-in-inter-alia-this-fall/
  ['inter-alia-2026', 'inter-alia-west-end-2026', 'inter-alia-west-end-2025'],
  // https://shubert.nyc/press/the-olivier-award-winning-smash-hit-play-giant-by-mark-rosenblatt-will-open-on-broadway-in-march-2026/
  ['giant-2026', 'giant-west-end-2025', 'giant-royal-court-off-west-end-2024'],
  // Existing transferOf/transferredTo: Robert Icke's Wyndham's staging, not the Old Vic revival.
  ['oedipus-2025', 'oedipus-west-end-2024'],
  // Dated priorRuns in shows.json: London Palladium and Theatre Royal Drury Lane respectively.
  // https://thejamielloydcompany.com/news/
  ['evita-2026', 'evita-west-end-2025'],
  ['much-ado-about-nothing-2026', 'much-ado-about-nothing-west-end-2025'],
  // Broadway follows London on the same international production's itinerary.
  // https://apnews.com/article/2c2425dfa5df51aa9e20cb7632cfd6d0
  ['now-you-see-me-live-2026', 'now-you-see-me-live-off-west-end-2026'],
  // Tye Blue directs both productions (creativeTeam); the 2022 NY premiere predates London.
  ['titanique-2026', 'titanique-west-end-2024'],
  // https://shubert.nyc/press/the-comedy-about-spies-infiltrates-broadway/
  // https://www.mischiefcomedy.com/news/17-venues-announced-for-the-first-ever-uk-tour-of-the-comedy-about-spies/
  ['the-comedy-about-spies-2027', 'the-comedy-about-spies-west-end-2026', 'the-comedy-about-spies-west-end-2025'],
];

/**
 * Resolve confirmed production chains before the conservative title fallback.
 * Unverified multiple runs still skip: neither the latest date nor a shared
 * playwright/director alone proves that two revivals are the same production.
 */
function findLondonRun(show, shows, { hasScore } = {}) {
  if (!show || !NY_CATEGORIES.has(show.category)) return { london: null, reason: 'not a Broadway or Off-Broadway show' };
  // Hidden homes can retain public score JSON; neither matching path may publish them.
  const candidates = (Array.isArray(shows) ? shows : []).filter(s => s && s._devOnly !== true && s.id !== show.id && LONDON_CATEGORIES.has(s.category) && _sameTitle(show.title, s.title));
  if (show.provisional === true) return { london: null, reason: 'a provisional New York row' };
  if (candidates.length === 0) return { london: null, reason: 'no London run with this title' };
  const chain = LONDON_PRODUCTION_CHAINS.find(ids => ids[0] === show.id);
  if (chain) {
    const ny = _runStart(show);
    if (ny === null) return { london: null, reason: 'a run has no opening or previews date' };
    // The registry identifies the staging, not its availability. Keep type,
    // dates and scores as runtime guards, and never substitute another revival.
    const runs = candidates.filter(s => chain.includes(s.id) && s.provisional !== true &&
      show.type && s.type === show.type && _runStart(s) !== null &&
      _runStart(s) <= ny && ny - _runStart(s) <= LONDON_COMPARE_MAX_YEARS * YEAR_MS);
    if (!runs.length) return { london: null, reason: 'no earlier London run in the confirmed production chain' };
    if (typeof hasScore !== 'function' || !hasScore(show.id)) return { london: null, reason: 'a run has no Critic Score' };
    const scored = runs.filter(s => hasScore(s.id)).sort((a, b) => _runStart(b) - _runStart(a));
    if (!scored.length) return { london: null, reason: 'a run has no Critic Score' };
    if (scored.length > 1 && _runStart(scored[0]) === _runStart(scored[1])) return { london: null, reason: 'ambiguous: London runs share an opening date' };
    return { london: scored[0], reason: 'most recent scored London run in the confirmed production chain' };
  }
  if (candidates.length > 1) return { london: null, reason: `ambiguous: ${candidates.map(c => c.id).join(', ')}` };
  const london = candidates[0];
  if (!show.type || !london.type || show.type !== london.type) return { london: null, reason: `different type (${show.type || 'unknown'} vs ${london.type || 'unknown'})` };
  if (_isClassicRevival(show) || _isClassicRevival(london)) return { london: null, reason: 'a classic revival' };
  // Two New York rows for one London run (an Off-Broadway run, then the Broadway transfer) would
  // each claim it and post twice: neither matches.
  const nyTwins = (Array.isArray(shows) ? shows : []).filter(s => s && s.id !== show.id && NY_CATEGORIES.has(s.category) && _sameTitle(show.title, s.title) && s.type === show.type);
  if (nyTwins.length) return { london: null, reason: `ambiguous New York side: ${nyTwins.map(c => c.id).join(', ')}` };
  const ny = _runStart(show);
  const lon = _runStart(london);
  if (ny === null || lon === null) return { london: null, reason: 'a run has no opening or previews date' };
  const gapYears = (ny - lon) / YEAR_MS;
  if (gapYears < 0) return { london: null, reason: 'the London run is later' };
  if (gapYears > LONDON_COMPARE_MAX_YEARS) return { london: null, reason: `the London run is ${gapYears.toFixed(1)} years earlier` };
  if (typeof hasScore !== 'function' || !hasScore(show.id) || !hasScore(london.id)) return { london: null, reason: 'a run has no Critic Score' };
  return { london, reason: `same title and type, London run ${gapYears.toFixed(1)} years earlier` };
}

/**
 * Every Broadway / Off-Broadway show with a London run (see findLondonRun).
 * @returns {Array<{showId: string, londonId: string, reason: string}>}
 */
function detectLondonComparePairs(shows, opts) {
  const out = [];
  for (const show of Array.isArray(shows) ? shows : []) {
    const { london, reason } = findLondonRun(show, shows, opts);
    if (london) out.push({ showId: show.id, londonId: london.id, reason });
  }
  return out;
}

module.exports = {
  detectTransferPairs, detectLondonTransferPairs, findLondonRun, detectLondonComparePairs,
  TITLE_JACCARD_THRESHOLD, LONDON_TRANSFER_WINDOW_DAYS, LONDON_COMPARE_MAX_YEARS,
  sameTitle: _sameTitle,
};
