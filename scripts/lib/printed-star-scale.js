'use strict';
/**
 * printed-star-scale.js (BRO-8350): what a run of stars is out of, when the run itself does not say.
 *
 * Two mistakes kept storing a wrong star, and so a wrong score, after the reader had counted the stars right:
 *   - A model asked for "N/M" answers "2/4" for a bare "**". The rating vote stored that guess over a right 2/5 (Burn
 *     This, Theater Life, a five-star outlet), and for "****" it said "4/4", which the save guard (full-run-star.js)
 *     turned back into 4/5. The verdict then no longer matched the stored star, so the same review was asked, changed
 *     back and queued for a paid re-score on every run (Junk: seven times on 2026-12-31).
 *   - Bloomberg printed its key under each review: "**** Do Not Miss, *** Excellent, ** Average, * Poor" until April
 *     2012, five stars from October 2012. Nothing read the key, so 33 four-star-era ratings were stored out of five.
 */
const VERDICT_WORD = /^\s*(?:[-–—=:]\s*)?(?:\([\d.]+ (?:asterisks|filled)[^)]*\)\s*)?(?:do not miss|don['’]t miss|must[- ]see|fantastic|outstanding|exceptional|superb|excellent|terrific|very good|good|recommended|worthwhile|average|so[- ]so|fair|okay|ok|mediocre|disappointing|poor|bad|terrible|awful|worthless|avoid|skip)\b/i;
const MAX_LABEL = 45;

/**
 * PURE. The outlet's own star key ("**** Excellent *** Good ** Fair * Poor"): every run from the top down to one star,
 * in order, each with a short label. Returns the top (4 or 5), or null. At least all but one label must be a word of
 * judgment: a column that rates four shows from four stars down to one has titles there.
 */
function starKeyScale(text) {
  const t = String(text || '');
  const runs = [...t.matchAll(/(?<![*★])([*★])\1{0,4}(?![*★])/g)].map((m) => ({ n: m[0].length, at: m.index, end: m.index + m[0].length }));
  for (let i = 0; i < runs.length; i++) {
    const top = runs[i].n;
    if (top !== 4 && top !== 5) continue;
    const key = runs.slice(i, i + top);
    // The lower rows of a five-star key whose top row was not recognised.
    if (top === 4 && i > 0 && runs[i - 1].n === 5 && runs[i].at - runs[i - 1].end <= 2 * MAX_LABEL) continue;
    if (key.length < top || !key.every((r, k) => r.n === top - k && (k === 0 || r.at - key[k - 1].end <= MAX_LABEL))) continue;
    if (key.filter((r) => VERDICT_WORD.test(t.slice(r.end, r.end + MAX_LABEL))).length >= top - 1) return top;
  }
  return null;
}

/** The text the vote reads (rating-vote-settlement.js buildPrompt), so the vote and the save guard see the same key. */
const keyText = (d) => String((d && (d.fullText || d.excerpt)) || '');

/**
 * PURE. A rating a model read in this record's text, on the scale it is really out of. "N/M" stands when the text states
 * or draws that scale; otherwise M was a guess, and the scale is the outlet's key in the text, its registered scale, or
 * that of the rating on record. `quote` is the model's own quote of the stars. Letters and percentages pass through.
 */
function onPrintedScale(d, rating, quote = '', { starScale, recorded = null } = {}) {
  const frac = (r) => /^\s*(\d(?:\.\d+)?)\s*(?:\/|out of)\s*([1-5])(?:\.0)?\s*(?:stars?)?\s*$/i.exec(String(r ?? ''));
  const m = frac(rating);
  if (!m) return rating;
  const n = Number(m[1]);
  const text = keyText(d);
  const key = starKeyScale(text);
  let scale = key && n <= key ? key : null;
  if (!scale) {
    const { countRuns } = require('./page-rating-view');
    const { shownScale } = require('./page-rating-policy');
    if (shownScale(Number(m[2]), countRuns(String(quote || '')).trim(), countRuns(text), n)) scale = Number(m[2]);
  }
  if (!scale) {
    const registered = starScale !== undefined ? starScale : require('./score-parsers').getStarScaleForOutlet(d && d.outletId);
    const rec = frac(recorded);
    scale = [registered, rec && Number(rec[2]), Number(m[2])].find((s) => (s === 4 || s === 5) && n <= s) || 5;
  }
  // The save guard has the last word on a full run, rescaled or not: what the vote returns must be what gets stored, or
  // it asks again. So the scale on record alone never makes a bare "****" four out of four.
  const out = scale === Number(m[2]) ? String(rating) : `${m[1]}/${scale}`;
  return require('./full-run-star').fullRunCorrection(d, out, { starScale }) || out;
}

module.exports = { starKeyScale, keyText, onPrintedScale };
