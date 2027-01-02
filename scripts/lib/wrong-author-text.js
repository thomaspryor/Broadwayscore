'use strict';
/**
 * Another critic's article saved as this critic's review (BRO-10429).
 *
 * February 2026 browser runs sometimes saved the page that was still open from the previous review. The record then
 * shows its own name and link with a colleague's text. Re-reading the page fixes it; when the page is gone, the record's
 * own excerpt is all that is left, and apply-audit-flags.js --files
 * sets the borrowed text aside so the score rests on that excerpt. This module only says whose text it is.
 *
 * Pure: callers read and write the files.
 */
const { getExcerpts } = require('./excerpt-fields');
const { DEFAULT_MIN_TEXT_LENGTH } = require('./scorable-text');
const { isBylineAttestedInText } = require('./byline-attestation');
const { isPlaceholderCritic } = require('./cross-outlet-pair-policy');
const { sixWordRuns, runOverlap } = require('./same-text-across-outlets');
const { areSameCriticFuzzy } = require('./review-guards');

const MIN_SHARED = 0.75;

const nameKey = (n) => String(n).normalize('NFKD').toLowerCase().replace(/[^a-z0-9]/g, '');
const sameCritic = (a, b) => nameKey(a) === nameKey(b) || areSameCriticFuzzy(a, b); // the fuzzy match skips exact ones

/**
 * Whose text is this record holding? Looks for a colleague of the same show, under a different name, with the same text.
 * @param {{file:string,data:Object}} target
 * @param {{file:string,data:Object}[]} colleagues  the show's other records
 * @returns {{ok:true,file:string,critic:string,shared:number}|{ok:false,reason:string}}
 */
function findTextOwner(target, colleagues) {
  const d = target.data;
  if (d._locked === true) return { ok: false, reason: 'locked' };
  if (!d.fullText) return { ok: false, reason: 'holds no text' };
  if (isPlaceholderCritic(d.criticName)) return { ok: false, reason: 'no critic name, so the text may be its own' };
  if (getExcerpts(d).join(' ').length < DEFAULT_MIN_TEXT_LENGTH) return { ok: false, reason: 'no excerpt of its own long enough to score' };
  // Shared text cannot say which of the two wrote it; a byline can.
  if (isBylineAttestedInText(d.criticName, d.fullText)) return { ok: false, reason: 'its own critic signs this text' };
  const runs = sixWordRuns(d.fullText);
  let best = null;
  for (const { file, data } of colleagues) {
    if (file === target.file || !data.fullText || isPlaceholderCritic(data.criticName)) continue;
    if (sameCritic(d.criticName, data.criticName)) continue;
    const shared = runOverlap(runs, sixWordRuns(data.fullText));
    if (shared !== null && shared >= MIN_SHARED && (!best || shared > best.shared)) best = { ok: true, file, critic: data.criticName, shared };
  }
  return best || { ok: false, reason: `no colleague holds ${MIN_SHARED * 100}% of this text` };
}

module.exports = { findTextOwner, MIN_SHARED };
