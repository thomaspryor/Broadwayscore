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
  const current = violationUrlsByKey(currentHits);
  const prev = prevSnapshot && typeof prevSnapshot === 'object' ? prevSnapshot : {};
  const prevKeys = new Set(Array.isArray(prev.violationKeys) ? prev.violationKeys : []);
  const seen = new Set();
  for (const [key, url] of violationUrlsByKey(prev.hits)) {
    if (!url) continue;
    const [showId, filename] = key.split('::');
    seen.add(`${url}|show:${showId}`);
    seen.add(`${url}|file:${filename}`);
  }
  return [...current.entries()]
    .filter(([key, url]) => {
      if (prevKeys.has(key)) return false;
      if (!url) return true;
      const [showId, filename] = key.split('::');
      return !seen.has(`${url}|show:${showId}`) && !seen.has(`${url}|file:${filename}`);
    })
    .map(([key]) => key);
}

module.exports = { shouldWriteSnapshot, newViolationKeysSince, violationUrlsByKey };
