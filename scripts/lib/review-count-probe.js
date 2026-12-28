'use strict';

const fs = require('fs');
const path = require('path');
const { isIncludableForRebuild, canonicalizeUrlForDedup } = require('./review-guards');
const { findPriorRunSiblings } = require('./prior-run-sibling');
const { isWithinPriorRun } = require('./wrong-production-autoclear');
const { createWithinShowDedup, namedBeforeUnknown, personKey } = require('./within-show-dedup');
const {
  countAggregate, fetchLiveRc, countLocalPerShowJson, computeDrift, classifyLiveRcPayload, isLiveRcMissingField,
} = require('./review-count-stages');

/**
 * Reads all JSON files in the show's review-texts directory, applies
 * isIncludableForRebuild to each, and returns counts.
 *
 * @param {string} showId
 * @param {string} reviewTextsRoot  default: 'data/review-texts'
 * @param {object} [show]  optional show context — pass when available so
 *   the predicate's stale-wrongShow override can fire (Codex ship-check
 *   2026-04-29). Omitted callers fail safe (over-exclude wrongShow files
 *   that would have cleared with show context).
 * @param {Array<object>} [allShows]  all shows.json entries — pass so reviews a
 *   returning show inherits from its declared earlier-run entry are counted
 * @returns {{ total: number, included: number, excluded: number, inherited?: number }}
 */
function countLocalIncluded(showId, reviewTextsRoot = 'data/review-texts', show, allShows) {
  const dir = path.join(reviewTextsRoot, showId);
  if (!fs.existsSync(dir)) {
    return { total: 0, included: 0, excluded: 0 };
  }
  // Named critics before "unknown" stubs, the order the rebuild relies on for
  // its unknown-critic dedup.
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort(namedBeforeUnknown);
  let included = 0;
  let excluded = 0;
  const dedup = createWithinShowDedup();
  const { haveUrl, havePerson } = dedup;
  for (const f of files) {
    let data;
    try {
      data = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    } catch {
      excluded++;
      continue;
    }
    // BRO-7080 (BRO-6438/6202 drift): pass the path so the syndication-secondary
    // and duplicateOf branches fire, and drop what the rebuild drops within a
    // show (same URL, same outlet+critic, an unknown-critic stub beside a named
    // critic at the outlet). Without these the drift check read 27 local vs 24
    // published for Benjamin Button and 36 vs 32 for Other Desert Cities.
    if (!isIncludableForRebuild(data, show, path.join(dir, f)) || dedup.isDuplicate(data)) {
      excluded++;
      continue;
    }
    included++;
    dedup.add(data);
  }

  // BRO-4759: reviews the rebuild inherits from a declared earlier-run entry
  // (priorRuns) publish on THIS show, so the local count must include them or
  // every returning show reads as "live ahead of local" drift.
  let inherited = 0;
  if (show && Array.isArray(allShows)) {
    for (const { sibling } of findPriorRunSiblings(show, allShows)) {
      const sibDir = path.join(reviewTextsRoot, sibling.id);
      if (!fs.existsSync(sibDir)) continue;
      for (const f of fs.readdirSync(sibDir).filter(n => n.endsWith('.json'))) {
        let data;
        try {
          data = JSON.parse(fs.readFileSync(path.join(sibDir, f), 'utf8'));
        } catch {
          continue;
        }
        if (!isIncludableForRebuild(data, sibling, path.join(sibDir, f))) continue;
        if (!isWithinPriorRun(data.publishDate, show.priorRuns)) continue;
        const cu = canonicalizeUrlForDedup(data.url);
        if (cu && haveUrl.has(cu)) continue;
        if (havePerson.has(personKey(data))) continue;
        haveUrl.add(cu);
        havePerson.add(personKey(data));
        inherited++;
      }
    }
  }
  return { total: files.length, included: included + inherited, excluded, inherited };
}

/**
 * BRO-931 #4 — "local 21 vs live 13" went unexplained for hours during the
 * Fear of 13 (2026-04-15) opening night. check-opening-night-drift.js's
 * grace-window logic (shouldAlert: only fire once the SAME fingerprint has
 * persisted across 2+ consecutive runs) previously built its fingerprint
 * from ALL FOUR stage counts (local, agg, localJson, live). During exactly
 * that incident shape — local/agg/localJson climbing every ~30min as new
 * reviews are gathered and rebuilt while live stays frozen — the fingerprint
 * changed on every single run, so `consecutiveCount` never reached the grace
 * threshold and the alert never fired for as long as local kept growing:
 * backwards, since a growing gap while live is stuck is the incident getting
 * WORSE, not resolving.
 *
 * The signal that must stay unchanged to prove "genuinely stuck, not just
 * mid-cascade" is whether LIVE has moved, not whether the whole tuple is
 * identical — the other three stages are expected to advance while the
 * pipeline is actively catching up; only a frozen live count means nothing
 * reached production. Keying the fingerprint on `live` alone lets the grace
 * window accumulate correctly in the exact scenario it exists to catch, and
 * still resets appropriately the moment live actually advances (even
 * slowly), since that's real progress, not a stuck state.
 */
function makeFingerprint(live) {
  return `${live ?? 'null'}`;
}

// Re-alert only after 6h if the same stuck state persists.
const SAME_FP_COOLDOWN_MS = 6 * 60 * 60 * 1000;
// Only alert once the SAME stuck state has been observed on 2+ consecutive runs.
const GRACE_CONSECUTIVE = 2;

/**
 * Returns true if we should fire an alert for this show given the current
 * fingerprint and state entry.
 *
 * Adversarial ship-check finding (BRO-931 #4 follow-up): `updateState` runs
 * every check, including healthy (non-drifting) runs, so `consecutiveCount`
 * was accumulating regardless of drift status. If live happened to hold the
 * same value through a healthy stretch and THEN a real drift appeared with
 * that same live value (a common shape — live freezes, then local/agg start
 * climbing on top of it), the fingerprint already matched the prior entry on
 * the very FIRST drifting run, so the grace window was pre-armed and alerted
 * immediately instead of waiting for 2 CONFIRMED-DRIFTING consecutive runs.
 * `aboveThreshold` closes this: a run only continues the grace window when
 * the PREVIOUS entry was also above threshold with the same fingerprint: a
 * healthy→drifting transition always restarts the count at 1, even when the
 * live value itself didn't change.
 *
 * Alert fires when:
 *   - Same fingerprint AND both runs above threshold AND 2+ consecutive runs
 *   - AND (never alerted before, OR >6h since the last alert)
 */
function shouldAlert(showId, fingerprint, drift, threshold, state) {
  if (drift <= threshold) return false;

  const entry = state[showId];
  if (!entry || entry.fingerprint !== fingerprint || !entry.aboveThreshold) {
    // New/changed fingerprint, or the previous run wasn't drifting — start (or restart) the grace window.
    return false; // Wait for next run to confirm
  }

  // Same fingerprint AND previous run was also above threshold.
  const consecutiveCount = (entry.consecutiveCount || 1) + 1;
  if (consecutiveCount < GRACE_CONSECUTIVE) return false;

  const now = Date.now();
  if (!entry.lastAlertTs) return true;
  return (now - entry.lastAlertTs) >= SAME_FP_COOLDOWN_MS;
}

/**
 * @param {boolean} aboveThreshold whether THIS run's drift exceeds the
 *   configured threshold — see shouldAlert's doc comment for why this must
 *   gate continuation of the grace window, not just fingerprint equality.
 */
function updateState(state, showId, fingerprint, didAlert, aboveThreshold, suppressed = false) {
  const entry = state[showId];
  const now = Date.now();

  if (!entry || entry.fingerprint !== fingerprint || !entry.aboveThreshold) {
    state[showId] = {
      fingerprint,
      firstSeen: now,
      consecutiveCount: 1,
      lastAlertTs: didAlert ? now : null,
      aboveThreshold,
      suppressed,
    };
  } else {
    state[showId] = {
      ...entry,
      consecutiveCount: (entry.consecutiveCount || 1) + 1,
      lastAlertTs: didAlert ? now : entry.lastAlertTs,
      aboveThreshold,
      suppressed,
    };
  }
}

/**
 * BRO-3475 (option c, owner-approved 2026-10-11): check-opening-night-drift.js
 * stamps lastAlertTs at DECIDE time, before the workflow's routing step ever
 * delivers the alert. When delivery then fails, the 6h same-fingerprint
 * cooldown has already been consumed and the next cron run stays silent.
 *
 * True when a routed alert did not get through: routeAlert() threw, or it
 * returned dispatchOk:false (a tracker it tried to file was not filed).
 */
function isAlertDeliveryFailure({ threw = false, result = null } = {}) {
  if (threw) return true;
  return !!result && result.dispatchOk === false;
}

/**
 * Pure: un-stamp the decide-time lastAlertTs for showId so the next run (still
 * on the same fingerprint, still above threshold) alerts again instead of
 * sitting out the cooldown. Only touches the entry when its fingerprint still
 * matches the row that failed to deliver. Returns true when it changed state.
 */
function rearmFailedAlert(state, showId, fingerprint) {
  if (!state || typeof state !== 'object') return false;
  const entry = state[showId];
  if (!entry || entry.fingerprint !== fingerprint || entry.lastAlertTs == null) return false;
  state[showId] = { ...entry, lastAlertTs: null };
  return true;
}

/**
 * File wrapper around rearmFailedAlert() for the workflow's routing step.
 * Never throws (the routing step must keep going for the remaining shows);
 * returns { rearmed, error }.
 */
function rearmFailedAlertInFile(stateFile, showId, fingerprint) {
  try {
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    const rearmed = rearmFailedAlert(state, showId, fingerprint);
    if (rearmed) fs.writeFileSync(stateFile, JSON.stringify(state, null, 2) + '\n');
    return { rearmed, error: null };
  } catch (err) {
    return { rearmed: false, error: (err && err.message) || String(err) };
  }
}

module.exports = {
  isAlertDeliveryFailure,
  rearmFailedAlert,
  rearmFailedAlertInFile,
  countLocalIncluded,
  countAggregate,
  fetchLiveRc,
  countLocalPerShowJson,
  computeDrift,
  classifyLiveRcPayload,
  isLiveRcMissingField,
  makeFingerprint,
  shouldAlert,
  updateState,
};
