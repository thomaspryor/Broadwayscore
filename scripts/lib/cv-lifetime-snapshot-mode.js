'use strict';

function shouldWriteSnapshot(argv, showId) {
  return !showId && !argv.includes('--no-snapshot') && !argv.includes('--check-only');
}

/** showId::filename -> url for every violation in a sweep's hits. */
function violationUrlsByKey(hits) {
  const out = new Map();
  for (const h of hits || []) {
    for (const v of (h && h.violations) || []) {
      const url = v && typeof v.url === 'string' && /^https?:\/\//.test(v.url) ? v.url : null;
      out.set(`${h.showId}::${v.filename}`, url);
    }
  }
  return out;
}

/**
 * BRO-7894: the violation keys that are NEW since the previous snapshot. A key is not new when it
 * was in the previous run, or when the previous run listed the same review url under the same
 * show (a byline rename: critic--unknown.json -> critic--name.json) or under the same filename (a
 * show-id rename: west-end -> off-west-end recategorisation). Before this, those renames re-listed
 * an already-known violation as new and re-fired the daily lifetime-sweep row: 20 of 106 past
 * "new" hits, Oct 14 - Dec 21 2026, whole alarm days on Nov 4 and Nov 5. A known url under a
 * different show AND a different filename stays new (the same article misfiled on a second show,
 * Codex ship-check 2026-12-22). Read from the previous snapshot's hits (written in full each run).
 */
function newViolationKeysSince(currentHits, prevSnapshot) {
  const listed = listedIn(prevSnapshot);
  return [...violationUrlsByKey(currentHits).entries()].filter(([key, url]) => !listed(key, url)).map(([key]) => key);
}

/** (key, url) => did this snapshot already report the row, under this key or (a rename) this url? The rule above. */
function listedIn(prevSnapshot) {
  const prev = prevSnapshot && typeof prevSnapshot === 'object' ? prevSnapshot : {};
  const prevKeys = new Set(Array.isArray(prev.violationKeys) ? prev.violationKeys : []);
  const seen = new Set();
  for (const [key, url] of violationUrlsByKey(prev.hits)) {
    if (!url) continue;
    const [showId, filename] = key.split('::');
    seen.add(`${url}|show:${showId}`);
    seen.add(`${url}|file:${filename}`);
  }
  return (key, url) => {
    if (prevKeys.has(key)) return true;
    if (!url) return false;
    const [showId, filename] = key.split('::');
    return seen.has(`${url}|show:${showId}`) || seen.has(`${url}|file:${filename}`);
  };
}

const MAX_SNAPSHOT_AGE_HOURS = 48;

/**
 * BRO-7894: what the last snapshot tells this sweep about rows still waiting for the vote or the rebuild.
 * pendingSince = the clocks it holds. undefined = no clocks, when the snapshot is missing or older than 48h: its commit
 * step may be failing, and clocks that are never saved would start again every run and hide a stuck row for good. A row
 * then waits only on its own stamps (a verdict or takedown under 36h old), and the digest reports the old snapshot itself.
 * Accepted limit: when one save fails, a clock that was only in the lost copy starts again. That needs a saved snapshot
 * under 48h old, and once any save succeeds the clock is kept, so it adds at most 48h to a row's wait. isOpen = did it already report this row (it then stays listed until settled).
 */
function waitingContext(prevSnapshot, now = Date.now()) {
  const age = now - Date.parse((prevSnapshot && prevSnapshot.updatedAt) || '');
  const usable = age <= MAX_SNAPSHOT_AGE_HOURS * 3600000; // NaN (no date) is not usable
  return { pendingSince: usable ? (prevSnapshot.pendingSince || {}) : undefined, isOpen: listedIn(prevSnapshot) };
}

module.exports = { waitingContext, MAX_SNAPSHOT_AGE_HOURS, shouldWriteSnapshot, newViolationKeysSince, violationUrlsByKey };
