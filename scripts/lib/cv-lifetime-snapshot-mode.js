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
 * BRO-7894: the violation keys that are NEW since the previous snapshot. A key is new only when
 * neither the key nor its review url was in the previous run. Before this, a show-id rename
 * (west-end -> off-west-end recategorisation) or a byline rename (critic--unknown.json ->
 * critic--name.json) re-listed an already-known violation as new and re-fired the daily
 * lifetime-sweep row: 20 of 106 past "new" hits, Oct 14 - Dec 21 2026, whole alarm days on
 * Nov 4 and Nov 5. Older snapshots without violationUrls fall back to their hits.
 */
function newViolationKeysSince(currentHits, prevSnapshot) {
  const current = violationUrlsByKey(currentHits);
  const prev = prevSnapshot && typeof prevSnapshot === 'object' ? prevSnapshot : {};
  const prevKeys = new Set(Array.isArray(prev.violationKeys) ? prev.violationKeys : []);
  const prevUrls = new Set(Array.isArray(prev.violationUrls)
    ? prev.violationUrls
    : [...violationUrlsByKey(prev.hits).values()].filter(Boolean));
  return [...current.entries()]
    .filter(([key, url]) => !prevKeys.has(key) && !(url && prevUrls.has(url)))
    .map(([key]) => key);
}

module.exports = { shouldWriteSnapshot, newViolationKeysSince, violationUrlsByKey };
