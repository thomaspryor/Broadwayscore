/**
 * opening-night-selection — the single "which shows are in their opening-night
 * window" predicate, lifted verbatim from opening-night-orchestrator.yml's
 * inline `node -e` (2026-07-24) so the orchestrator and the local
 * opening-night monitor launcher can't silently drift apart. The monitor's
 * deliberately-broader selection (it exists to catch shows the orchestrator's
 * trust/status gates skip — the documented WE untrusted-openingDateSource
 * starvation class) is expressed as OPTIONS on the same predicate, not a fork.
 *
 * Defaults reproduce the orchestrator's historical behavior exactly; the
 * parity test (opening-night-selection.test.mjs) locks that in with the
 * pre-extraction logic inlined as a fixture.
 */

const { isTrustedPressNightSource } = require('./press-night-trust.js');

/**
 * @param {Array} shows           shows.json `.shows` array
 * @param {object} [opts]
 * @param {string} [opts.market]  '' (all) | 'broadway' | 'west-end' — broadway
 *                                includes off-broadway; west-end includes
 *                                off-west-end (matches orchestrator $MARKET)
 * @param {Date}   [opts.now]     injection point for tests
 * @param {number} [opts.lookbackDays]   default 21 (tier-3 outlets publish 7-14d
 *                                late; BWW RR seen at +14d — Heated Rivalry)
 * @param {number} [opts.lookAheadHours] default 6 (the 23:00 UTC cron fires
 *                                before midnight; still discover "tomorrow")
 * @param {boolean} [opts.includeUntrusted] monitor-only: ignore the WE
 *                                untrusted-openingDateSource pre-open gate
 * @param {boolean} [opts.ignoreStatus]     monitor-only: ignore the status gate
 *                                (announced/closed shows with a date in-window
 *                                still selected — the Sherlock Holmes class)
 * @param {object} [opts.evidence] review-evidence `shows` map (see
 *                                lib/review-evidence.js). A show with FRESH
 *                                evidence — a roundup naming it published
 *                                within the lookback window — is selected
 *                                regardless of openingDate/status/trust gates
 *                                (only the market filter applies). This is
 *                                the evidence-anchored arm from the v2
 *                                reconciler plan: Broad Strokes 2026-07-29
 *                                had 11 published reviews and openingDate
 *                                null, so every date-driven gate below said
 *                                "not opening" while the world said "opened".
 * @returns {Array} matching show objects (not just ids)
 */
const { hasFreshEvidence } = require('./review-evidence.js');
const { pressNightDate } = require('./press-night-embargo.js');

function selectOpeningNightShows(shows, opts = {}) {
  const {
    market = '',
    now = new Date(),
    lookbackDays = 21,
    lookAheadHours = 6,
    includeUntrusted = false,
    ignoreStatus = false,
    evidence = null,
  } = opts;

  const lookAhead = new Date(now.getTime() + lookAheadHours * 60 * 60 * 1000);
  const cutoff = new Date(now);
  cutoff.setDate(cutoff.getDate() - lookbackDays);
  cutoff.setHours(0, 0, 0, 0);

  const marketMatches = (s) => {
    const cat = s.category || 'broadway';
    if (market === 'broadway') return cat === 'broadway' || cat === 'off-broadway';
    if (market === 'west-end') return cat === 'west-end' || cat === 'off-west-end';
    return true;
  };

  return shows.filter(s => {
    const cat = s.category || 'broadway';
    // Evidence-anchored arm: published-roundup evidence trumps every
    // catalogue-date gate. Closed shows stay excluded — a late roundup for a
    // run that already closed is coverage work, not opening-night work, and
    // it flows through the coverage ledger's own evidence arm instead.
    if (evidence && s.status !== 'closed'
        && hasFreshEvidence(evidence, s.id || s.slug, { now, lookbackDays })) {
      return marketMatches(s);
    }
    // OB/OWE shows frequently open "cold" with no formal press night, so
    // openingDate is often null — which would exclude them from discovery
    // entirely (Are You Now Or Have You Ever Been: 0 reviews despite 3+
    // published, 2026-06-15). For those cold-open markets, fall back to
    // previewsStartDate as the discovery anchor. Press-night markets
    // (broadway/west-end) keep requiring a real openingDate.
    const isColdOpenMarket = cat === 'off-broadway' || cat === 'off-west-end';
    const effectiveOpening = s.openingDate || (isColdOpenMarket ? s.previewsStartDate : null);
    if (!effectiveOpening) return false;
    if (!ignoreStatus) {
      // Include 'previews' shows whose (effective) opening date has passed or
      // is within the look-ahead — the 23:00 UTC cron fires before midnight,
      // so we need to catch shows opening "tomorrow" in UTC terms.
      const validStatus = s.status === 'open' || s.status === 'upcoming' ||
        (s.status === 'previews' && new Date(effectiveOpening) <= lookAhead);
      if (!validStatus) return false;
    }
    if (!marketMatches(s)) return false;
    // WE shows with an UNTRUSTED openingDateSource (e.g. todaytix) may carry
    // a preview date rather than a real press night, so the orchestrator
    // doesn't poll them in the previews-anticipation window — but ONCE the
    // show is genuinely 'open', discovery MUST run (A Life in Four Seasons:
    // 2 of 7+ reviews, 2026-06-15). The monitor passes includeUntrusted to
    // drop this gate entirely — catching exactly the shows it starves.
    if (!includeUntrusted && cat === 'west-end' && !isTrustedPressNightSource(s.openingDateSource)
        && s.status !== 'open') {
      return false;
    }
    // Keep opening-party collection, and also reach a later embargo after the opening falls outside lookback.
    return [effectiveOpening, pressNightDate(s)].filter(Boolean).some((date) => {
      const d = new Date(date);
      d.setHours(0, 0, 0, 0);
      return d >= cutoff && d <= lookAhead;
    });
  });
}

/**
 * Count shows in an active opening-night window, reading shows.json from
 * disk. Extracted from scripts/check-bd-breaker.js (2026-08) so both that
 * script and scripts/check-sd-breaker.js consult the SAME implementation for
 * their trip-severity decision — a hand-copied second version would let the
 * two silently drift (a lesson the shared selectOpeningNightShows predicate
 * above already encodes for the orchestrator/monitor pair).
 *
 * Used for alert severity by both callers (default options — lookbackDays 3,
 * the selection default lookAheadHours 6) — the actual provider carve-out is
 * enforced elsewhere (brightdata-caps.js / scrapingdog-caps.js). lookbackDays
 * 3 because that question is "is a poller hammering this provider for a show
 * tonight", not "did a show open this month".
 *
 * `opts` lets other callers ask a related but DIFFERENT window question on the
 * same predicate rather than forking a new one — e.g. task #1315's budget
 * reservation, which needs [today-1, today+3] (protect a show's BD budget for
 * the ~3 days its late-arriving reviews trickle in), not the severity
 * question's narrower tonight-focused window. Passing `{lookbackDays: 1,
 * lookAheadHours: 72}` answers that without a second show-selection helper.
 * (Browserbase's reservation uses 48h instead, BRO-5243: see
 * OPENING_WINDOW_RESERVE_OPTS in browserbase-caps.js.)
 *
 * @param {string} showsPath - absolute path to data/shows.json
 * @param {object} [opts] - override selectOpeningNightShows options (merged
 *                          over the {lookbackDays: 3} default)
 * @returns {number}
 */
function countShowsInOpeningWindow(showsPath, opts = {}) {
  try {
    const fs = require('fs');
    const shows = JSON.parse(fs.readFileSync(showsPath, 'utf8'));
    const list = Array.isArray(shows) ? shows : shows.shows || [];
    return selectOpeningNightShows(list, { lookbackDays: 3, ...opts }).length;
  } catch {
    // Unknown → treated as "no active window" for severity only. A missing
    // shows.json must never change whether a breaker trips.
    return 0;
  }
}

module.exports = { selectOpeningNightShows, countShowsInOpeningWindow };

// CLI seam for opening-night-orchestrator.yml (replaces its inline node -e):
//   node scripts/lib/opening-night-selection.js --market=broadway
// Prints comma-separated show ids (empty output = no shows), matching the
// workflow's previous stdout contract exactly.
if (require.main === module) {
  const args = Object.fromEntries(process.argv.slice(2)
    .filter(a => a.startsWith('--'))
    .map(a => { const [k, v] = a.slice(2).split('='); return [k, v === undefined ? true : v]; }));
  const { shows } = require('../../data/shows.json');
  const { loadReviewEvidence } = require('./review-evidence.js');
  const selected = selectOpeningNightShows(shows, {
    market: args.market || '',
    evidence: loadReviewEvidence(),
  });
  if (selected.length > 0) console.log(selected.map(s => s.id).join(','));
}
