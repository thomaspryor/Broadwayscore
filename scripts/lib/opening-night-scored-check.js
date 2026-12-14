/**
 * Pure logic for the opening-night-scored alert (scripts/check-opening-night-scored.js).
 * Extracted per CLAUDE.md §15 so production behavior is locked in by a real test,
 * not re-implemented in a fixture.
 *
 * Category coverage matches opening-night-selection.js's marketMatches(): the
 * broadway market includes off-broadway, and the west-end market includes
 * off-west-end. Those shows flow through the same 'scored' stage-latency
 * pipeline (data/audit/stage-latency.jsonl has 89 off-broadway + 270
 * off-west-end 'scored' entries), so excluding them here was an oversight,
 * not a structural gap — see task #1737.
 */

const COVERED_CATEGORIES = new Set(['broadway', 'off-broadway', 'west-end', 'off-west-end']);

function etDateParts(date) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(date);
  const get = (t) => parts.find((p) => p.type === t).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

// ET calendar day is what "opening night" means — not UTC.
function etDateToday(now = new Date()) {
  return etDateParts(now);
}

function etDateYesterday(now = new Date()) {
  const d = new Date(now.getTime());
  d.setUTCHours(d.getUTCHours() - 24);
  return etDateParts(d);
}

// Covered window: shows that opened today OR yesterday (accounts for late-evening ET
// openings where reviews don't stage-latency-log until the next UTC day).
function selectOpeningWindowShows(shows, { today, yesterday }) {
  return shows.filter(
    (s) => (s.openingDate === today || s.openingDate === yesterday)
      && COVERED_CATEGORIES.has(s.category),
  );
}

function scoredShowIds(latencyLines, cutoffMs) {
  const scoredSet = new Set();
  for (const line of latencyLines) {
    if (!line) continue;
    try {
      const e = JSON.parse(line);
      if (e.stage !== 'scored') continue;
      if (!e.at || new Date(e.at).getTime() < cutoffMs) continue;
      scoredSet.add(e.showId);
    } catch { /* skip malformed line */ }
  }
  return scoredSet;
}

// BRO-6653: the 'scored' stage row is telemetry, committed by a late always() step that a
// cancelled or timed-out poller run never reaches (Showstopper! The Kids Show: review
// scored llm-v6/93 and live in reviews.json, no row). A show with an LLM-scored review
// published on/after its opening day was scored, so the missing row is not the stalled-scorer
// failure this alert is for. Preview-period reviews do not count (a stalled opening-night
// scorer must not be muted by an older score). Sources like human-review or
// originalScore-* are not LLM evidence, so those shows still alert.
const LLM_SCORE_SOURCE = /^(llm|anchored|adjudicated|starBand-content-score)/;

// Shows with any review published on/after their opening day (any score source).
function openingDayReviewShowIds(reviewsData, openingShows) {
  return reviewShowIds(reviewsData, openingShows, () => true);
}

function llmScoredShowIds(reviewsData, openingShows) {
  return reviewShowIds(reviewsData, openingShows, (r) => LLM_SCORE_SOURCE.test(r.scoreSource || ''));
}

function reviewShowIds(reviewsData, openingShows, accept) {
  const list = Array.isArray(reviewsData) ? reviewsData : (reviewsData && reviewsData.reviews) || [];
  const opening = new Map((openingShows || []).map((s) => [s.id, s.openingDate]));
  const set = new Set();
  for (const r of list) {
    if (!r || !opening.has(r.showId) || !accept(r)) continue;
    if (r.publishDate && r.publishDate >= opening.get(r.showId)) set.add(r.showId);
  }
  return set;
}

function findMissingScored(openingShows, scoredSet) {
  return openingShows.filter((s) => !scoredSet.has(s.id));
}

// Shows the review pipeline has actually collected text for (BRO-5975): a show with no
// reviews yet has nothing to score, and that gap belongs to the coverage gates.
// openingDayShowIds (optional, from reviews.json): when given, a non-zero 'rebuilt' count only
// counts for shows holding a review published on/after opening day. A preview-period blog
// review alone is not an opening-night review awaiting a score (BRO-6653, The Lives of Others).
// Identity of the article a stage row refers to: the URL inside reviewKey when present
// (outlet:critic:URL, critic part varies in casing/slug), else the lowercased key.
function articleKey(e) {
  const rk = e && e.reviewKey;
  if (!rk || typeof rk !== 'string') return null;
  const i = rk.search(/https?:\/\//i);
  if (i < 0) return rk.toLowerCase().replace(/\s+/g, '-');
  return rk.slice(i).toLowerCase().replace(/^https?:\/\/(www\.)?/, '').replace(/[?#].*$/, '').replace(/\/+$/, '');
}

function reviewedShowIds(latencyLines, openingDayShowIds) {
  const set = new Set();
  // Count distinct ARTICLES, not rows: one article emits review-first-seen AND review-text-collected
  // (and reviewKey casing differs between them), but only one `excluded` row (BRO-8778).
  const collected = new Map();
  const excluded = new Map();
  const bump = (m, id, e) => {
    const k = articleKey(e);
    const slot = m.get(id) || { keys: new Set(), keyless: 0 };
    if (k) slot.keys.add(k); else slot.keyless += 1;
    m.set(id, slot);
  };
  for (const line of latencyLines) {
    if (!line) continue;
    try {
      const e = JSON.parse(line);
      if (e.stage === 'scored') set.add(e.showId);
      else if (e.stage === 'rebuilt' && e.metadata && e.metadata.reviewCount > 0
        && (!openingDayShowIds || openingDayShowIds.has(e.showId))) set.add(e.showId);
      else if (e.stage === 'review-text-collected' || e.stage === 'review-first-seen') bump(collected, e.showId, e);
      else if (e.stage === 'excluded') bump(excluded, e.showId, e);
    } catch { /* skip malformed line */ }
  }
  // Collected text that never reached a rebuild is the stalled-scorer signature this alert
  // exists for, unless exclusions account for it (jest-to-impress: 2 collected, 9 excluded).
  for (const [id, c] of collected) {
    const x = excluded.get(id) || { keys: new Set(), keyless: 0 };
    // Keyless exclusion rows act as wildcards for whatever keyed/keyless collections remain unmatched.
    const unmatched = [...c.keys].filter((k) => !x.keys.has(k)).length + c.keyless;
    if (unmatched > x.keyless) set.add(id);
  }
  return set;
}

// The alert is for scoring that is overdue, not scoring still in flight: the cron fires
// ~1 PM ET, hours before a same-day press night's reviews exist (7 of 8 runs red on
// openings that scored later that night), so a show that opened today is not yet due,
// and a show with no collected reviews has nothing to score.
function findOverdueMissingScored(openingShows, scoredSet, reviewedSet, today) {
  return findMissingScored(openingShows, scoredSet)
    .filter((s) => s.openingDate !== today && reviewedSet.has(s.id));
}

module.exports = {
  openingDayReviewShowIds,
  llmScoredShowIds,
  reviewedShowIds,
  findOverdueMissingScored,
  COVERED_CATEGORIES,
  etDateToday,
  etDateYesterday,
  selectOpeningWindowShows,
  scoredShowIds,
  findMissingScored,
};
