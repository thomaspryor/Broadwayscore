'use strict';
// BRO-9161: one keeper-choice rule for every same-URL dedup writer. A named critic's file must not be
// marked duplicateOf an <outlet>--unknown sibling just because the Unknown scrape is longer or scored first
// (cleanup-dedup-comprehensive.js and cleanup-review-sources.js both ranked on length/score before byline, which
// produced the pairs BRO-9044 had to repair by hand). Pure, no fs.
const { explainFlipVeto } = require('./duplicate-direction-heal');

// A '--unknown.json' file whose criticName is a real name still counts as Unknown-sided; the heal's veto would
// otherwise call it 'winner-has-name' and refuse the swap. Judge the veto against a nameless copy.
function asUnnamed(data) { return { ...(data || {}), criticName: '' }; }

function isUnknownSided(file, data) {
  const nm = String((data && data.criticName) || '').trim().toLowerCase();
  return /--unknown\.json$/i.test(String(file || '')) || !nm || nm === 'unknown';
}

/**
 * Re-order a ranked same-URL group so the keeper (index 0) is a named file whenever the top-ranked entry is
 * Unknown-sided and a named entry can legitimately replace it (same veto rules as heal-duplicate-of-direction:
 * not flagged, real body, no score lost, anchored-winner length limits). Otherwise returns the ranking unchanged.
 * @param {Array<{file:string,data:object}>} ranked best-first
 * @returns {Array} new array, same members
 */
function preferNamedKeeper(ranked) {
  if (!Array.isArray(ranked) || ranked.length < 2) return ranked;
  const top = ranked[0];
  if (!isUnknownSided(top.file, top.data)) return ranked;
  const idx = ranked.findIndex((e, i) => i > 0 && !isUnknownSided(e.file, e.data) && explainFlipVeto(e.data, asUnnamed(top.data)) === null);
  if (idx <= 0) return ranked;
  return [ranked[idx], ...ranked.slice(0, idx), ...ranked.slice(idx + 1)];
}

module.exports = { preferNamedKeeper, isUnknownSided };
