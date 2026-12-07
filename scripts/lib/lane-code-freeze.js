'use strict';
// BRO-6650 (plan v2 S5-T2): flag a change to the opening-night lane code inside the 48h before a Broadway press night.
// A change to any file in rehearsal.js laneCodeFiles() changes the lane code hash, which disarms the lane until
// lane-rehearsal-recorded.yml re-passes under the new hash (about 20 min after the land). Pure decision; the CLI
// (scripts/lane-code-freeze-check.js) gathers the git and shows.json inputs. Advisory for now (CLAUDE.md rule 19).

// BRO-8907: the freeze window (-48h .. +6h, Broadway only) is defined once, in press-night-clock.js WINDOWS.laneFreeze.
const { WINDOWS, pressNightWindow } = require('./press-night-clock');
const MIN_REASON = 15;
// Line-anchored with no leading whitespace or quote marker, so a quoted revert body does not count; the reason needs words.
const BYPASS_RE = /^LANE-FREEZE-BYPASS:[ \t]*(.{15,}?)[ \t]*$/im;
// Scope (BRO-6650, decided once in press-night-clock.js, BRO-8907): Broadway only, so the freeze is never permanent.
// Deleted or renamed-away paths that no remaining file requires escape the HEAD hash list: these are the hashed
// roots that are walked or listed rather than required (rehearsal.js folder walk, LANE_EXTRA_FILES, scorer graph).
const ROOT_DELETE_RE = /^(scripts\/lib\/opening-night-lane\/|scripts\/llm-scoring\/|scripts\/opening-night-lane(-rehearse)?\.js$|\.github\/workflows\/opening-night-lane-live\.yml$|scripts\/lib\/models\.js$)/;

/** First LANE-FREEZE-BYPASS reason (>= 15 chars) in the commit messages, else null. */
function findOverride(commitMessages = []) {
  for (const m of commitMessages) {
    const hit = BYPASS_RE.exec(String(m || ''));
    if (hit && /[A-Za-z]{3}/.test(hit[1])) return hit[1];
  }
  return null;
}

/**
 * Broadway press nights whose freeze window contains nowMs, from the shared window (press-night-clock.js).
 * A show with an unusable embargo is skipped and listed in `skipped`, never fatal. Callers no longer pass an embargo
 * function: the embargo comes from the shared source.
 */
function nightsInWindow(shows, nowMs) {
  const w = pressNightWindow(shows, nowMs, { window: 'laneFreeze', includeClosed: true });
  const nights = w.nights.map((n) => ({ show: n.showId, openingDate: n.openingDate, embargoAt: n.embargoAt, hoursToEmbargo: n.hoursToEmbargo }));
  return { nights, skipped: w.skipped };
}

/**
 * @param {object} a changedFiles (repo-relative, new paths), deletedFiles (paths removed or renamed away), laneFiles
 *   (repo-relative laneCodeFiles() at HEAD), shows (array, or null when shows.json could not be read), nowMs,
 *   commitMessages[], disabled (kill switch)
 * @returns {{status:'clear'|'flagged'|'overridden'|'unknown'|'disabled', reason, files[], nights[], skipped[], override?}}
 */
function evaluateFreeze({ changedFiles = [], deletedFiles = [], laneFiles = [], shows = null, nowMs = Date.now(), commitMessages = [], disabled = false }) {
  if (disabled) return { status: 'disabled', reason: 'LANE_FREEZE_DISABLED is set', files: [], nights: [], skipped: [] };
  if (!Number.isFinite(nowMs)) return { status: 'unknown', reason: 'invalid current time', files: [], nights: [], skipped: [] };
  const lane = new Set(laneFiles);
  const files = [...new Set([...changedFiles.filter((f) => lane.has(f)), ...deletedFiles.filter((f) => lane.has(f) || ROOT_DELETE_RE.test(f))])].sort();
  if (!files.length) return { status: 'clear', reason: 'no lane code file changed', files, nights: [], skipped: [] };
  if (!Array.isArray(shows)) return { status: 'unknown', reason: 'shows.json unavailable, so the press-night calendar could not be checked', files, nights: [], skipped: [] };
  const { nights, skipped } = nightsInWindow(shows, nowMs);
  if (!nights.length && skipped.length) return { status: 'unknown', reason: `embargo unusable for ${skipped.join(', ')}, so the window could not be fully checked`, files, nights, skipped };
  if (!nights.length) return { status: 'clear', reason: `no Broadway press night within ${WINDOWS.laneFreeze.beforeMin / 60}h before to ${WINDOWS.laneFreeze.afterMin / 60}h after the embargo`, files, nights, skipped };
  const override = findOverride(commitMessages);
  if (override) return { status: 'overridden', reason: 'LANE-FREEZE-BYPASS given', files, nights, skipped, override };
  return { status: 'flagged', reason: 'lane code changed inside the pre-press-night freeze', files, nights, skipped };
}

module.exports = { evaluateFreeze, findOverride, nightsInWindow, MIN_REASON, BYPASS_RE, ROOT_DELETE_RE };
