'use strict';
const { isForumThreadUrl } = require('./talkinbroadway-forum-link');
const { CROSS_OUTLET_CLEAR_PREFIX } = require('./review-filter');
/**
 * Pick which file "owns" each content fingerprint within one show, for the
 * duplicateTextOf flag written by scripts/backfill-review-flags.js (1C).
 *
 * BRO-4188: the old rule was "first file in readdir order wins". When a
 * same-URL byline pair (scripts/dedupe-same-url-bylines.js) had the loser
 * sorting first, the weekly backfill pointed the canonical at its own loser
 * (duplicateTextOf), the daily dedupe cleared it again, and the same-url gate
 * spiked to 205 groups every Sunday.
 *
 * Rule: prefer a file that is not already a duplicate of something
 * (no duplicateOf), then one whose url is not a forum repost, then one
 * without duplicateTextOf, then readdir order.
 *
 * BRO-8206: a Talkin' Broadway All That Chat forum thread
 * (allthatchat_new/d.php) carried the same text as Alix Cohen's Theater
 * Pizzazz review. "talkinbroadway--" sorts before "theater-pizzazz--", so the
 * forum repost owned the text and the real article was hidden as its
 * duplicate (reader submission #1200 could not go live). A forum repost
 * never owns text a real outlet page also carries. The forum rank outweighs
 * duplicateTextOf so a stale pointer written under the old rule heals in
 * one weekly run.
 *
 * BRO-9183: a file whose text was just read from its own outlet's page (the clear note review-filter.js leaves on a
 * forced refetch) owns that text outright. Without this the weekly run pointed it back at the sibling holding its words
 * by mistake: TheaterMania's Water for Elephants review was hidden behind a Deadline file with TheaterMania's text.
 *
 * BRO-10549: a file already ruled out (wrong show, wrong production, not a review) never owns text that a good file also
 * carries. The caller sets `invalid` from isTargetInvalidated, the same test heal-orphaned-duplicate-pointers.js clears
 * by. Before, the two undid each other: 21 good reviews (the NYT on The Unknown, Vulture on Once) were hidden behind a
 * ruled-out copy by every weekly run and released by the next rebuild.
 *
 * @param {Array<{file:string, fingerprint:string, url?:string, duplicateOf?:string, duplicateTextOf?:string, duplicateClearReason?:string, invalid?:boolean}>} entries
 * @returns {Map<string,string>} fingerprint -> owner file
 */
function pickFingerprintOwners(entries) {
  const readFromOwnPage = e => !e.duplicateOf && !isForumThreadUrl(e.url) && String(e.duplicateClearReason || '').startsWith(CROSS_OUTLET_CLEAR_PREFIX);
  const rank = e => (e.invalid ? 16 : 0) + (readFromOwnPage(e) ? -8 : 0) + (e.duplicateOf ? 4 : 0) + (isForumThreadUrl(e.url) ? 2 : 0) + (e.duplicateTextOf ? 1 : 0);
  const best = new Map();
  for (const e of entries) {
    if (!e || !e.fingerprint) continue;
    const cur = best.get(e.fingerprint);
    if (!cur || rank(e) < rank(cur)) best.set(e.fingerprint, e);
  }
  const owners = new Map();
  for (const [fp, e] of best) owners.set(fp, e.file);
  return owners;
}

/**
 * The duplicateTextOf target for `file`, or null when it should carry none.
 * Never points a file at itself, and never at a file that declares itself
 * duplicateOf `file` (that would make a two-file cycle; 1C never rewrites
 * duplicateOf, so that pointer survives the run).
 *
 * The owner's own duplicateTextOf is NOT checked: the owner's target is
 * itself, so backfill-review-flags 1C clears that pointer in the same run.
 * Checking its pre-run value only blocked the correct pointer and made a
 * stale pair take two weekly runs to heal, both files counting in between
 * (BRO-8206).
 *
 * @param {string} file
 * @param {string|undefined} owner  owner file for this file's fingerprint
 * @param {{duplicateOf?:string, duplicateTextOf?:string}|undefined} ownerData
 */
function duplicateTextTarget(file, owner, ownerData) {
  if (!owner || owner === file) return null;
  if (ownerData && ownerData.duplicateOf === file) return null;
  return owner;
}

/**
 * True when `data` must not be marked a copy of `sibling`: the sibling is ruled out and this file is not (BRO-10549).
 * Used by collect-review-texts.js 1C, which compares one file against its siblings instead of picking an owner.
 */
function siblingRuledOut(data, sibling) {
  const { isTargetInvalidated } = require('./orphaned-duplicate-pointer-heal');
  return isTargetInvalidated(sibling) && !isTargetInvalidated(data);
}

module.exports = { siblingRuledOut, pickFingerprintOwners, duplicateTextTarget };
