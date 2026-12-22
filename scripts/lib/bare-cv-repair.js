'use strict';
/**
 * BRO-9746 (found by BRO-7894): restore contentVerification verdicts that a rebase-conflict
 * restore stripped to bare flags ({wrongProduction, wrongArticle, isFilmTv} only: no confidence,
 * reasoning, verifiedAt, contentHash). The writer is fixed (restore-protected-fields.js
 * restoreCvContext); this repairs files written before it. Pure: the CLI reads git history.
 */
const FLAGS = ['wrongProduction', 'wrongArticle', 'isFilmTv'];

/** A verdict holding nothing but the three flags. */
function isBareVerdict(cv) {
  if (!cv || typeof cv !== 'object') return false;
  const keys = Object.keys(cv);
  return keys.length > 0 && keys.every((k) => FLAGS.includes(k));
}

/**
 * The fields to add back from the newest earlier version that carried a full verdict for the SAME
 * url whose flags equal the bare ones (same rule as restoreCvContext: every field except isValid,
 * never overwriting). null when no such version exists.
 * @param {object} current the record now on disk (bare verdict)
 * @param {object[]} history earlier versions of the record, newest first
 */
function restorableFields(current, history) {
  const cv = current && current.contentVerification;
  if (!isBareVerdict(cv) || !current.url) return null;
  for (const old of history || []) {
    const ocv = old && old.contentVerification;
    if (!ocv || typeof ocv !== 'object' || isBareVerdict(ocv)) continue;
    if (old.url !== current.url) continue;
    if (!ocv.verifiedAt && !ocv.contentHash) continue;
    if (FLAGS.some((f) => cv[f] !== undefined && cv[f] !== ocv[f])) continue;
    const add = {};
    for (const [k, v] of Object.entries(ocv)) {
      if (k === 'isValid' || FLAGS.includes(k) || cv[k] !== undefined) continue;
      add[k] = JSON.parse(JSON.stringify(v));
    }
    return Object.keys(add).length ? add : null;
  }
  return null;
}

module.exports = { isBareVerdict, restorableFields, FLAGS };
