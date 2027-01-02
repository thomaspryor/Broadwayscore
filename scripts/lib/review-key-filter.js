'use strict';
/**
 * BRO-8827: the driver's --review=SHOW/FILE.json,... filter. Pure.
 * A malformed flag throws: reading it as "no filter" would run a live pass over the whole corpus.
 */
const KEY_RE = /^[^/\s]+\/[^/\s]+\.json$/;

/** @param {string[]} argv @returns {Set<string>|null} null when the flag is absent */
function parseReviewKeys(argv) {
  const hits = (argv || []).filter((a) => /^--reviews?(=|$)/.test(a));
  if (!hits.length) return null;
  const lists = hits.map((a) => (a.startsWith('--review=') ? a.slice('--review='.length).split(',').map((s) => s.trim()).filter(Boolean) : []));
  const keys = lists.flat();
  const bad = keys.filter((k) => !KEY_RE.test(k));
  if (lists.some((l) => !l.length) || bad.length) throw new Error(`--review needs =SHOW/FILE.json[,...]${bad.length ? `; not a review key: ${bad.join(', ')}` : ''}`);
  return new Set(keys);
}

/** Asked-for keys with no planned candidate. */
function unplannedKeys(wanted, planned) {
  const have = new Set((planned || []).map((c) => c.reviewKey));
  return [...wanted].filter((k) => !have.has(k));
}

module.exports = { parseReviewKeys, unplannedKeys };
