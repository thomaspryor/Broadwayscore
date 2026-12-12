'use strict';
/**
 * BRO-8679: one write-time invariant for the opening-night lane. A syndicated copy (Chris Jones's Chicago Tribune
 * review reprinted in the NY Daily News, or the other way round on a given show) must never sit in a show's reviews
 * beside the original. The lane skips a copy at scoring time against its in-memory `taken` set and takes a published
 * copy down when the original lands, but both are batch-order dependent: on Dec 2 the lane took the Tribune copy down
 * at 04:51Z and a later batch put the same row back at 05:12Z. This check looks at the rows themselves, so no batch
 * order, stale `taken` seed or re-queued row can bring a copy back while its primary is present.
 *
 * Pure. Used by publish.js mergeShowRows (refuse an incoming copy) and rebuild-all-reviews.js (lease carry-over and the
 * lane-row floor, which is how the Opening Night Express and poller rebuilds write lane rows).
 */
const { getSyndicationPrimaries, findFullerSecondaryFile, criticFileSlug, SYNDICATION_PORTAL_OUTLETS, MARKET_PRIMACY_OVERRIDES } = require('../syndication-pairs');

const hasScore = (r) => r && r.assignedScore != null;

/**
 * The outlet id of a primary that is present among `rows` for `row`'s critic, or null when `row` is not a copy of
 * anything present. `rows` should hold the show's rows (the check also requires the same showId); `row` itself is
 * never its own primary. A primary without a score does not count (it never reaches the site).
 * @param {object} row candidate copy
 * @param {object[]} rows rows that would be live next to it
 * @param {{show?: object}} [opts] show record (market-primacy overrides key on it)
 * @returns {string|null}
 */
function presentPrimaryOf(row, rows, { show } = {}) {
  if (!row || !row.criticName || !row.outletId) return null;
  const slug = criticFileSlug(row.criticName);
  if (!slug) return null;
  // A critic whose primacy flips by market (Chris Jones: Daily News on Broadway, Tribune elsewhere) cannot be judged
  // without the show's market and opening date; guessing would refuse the original. The callers on the lane's write path always pass it.
  // A record without a market or an opening date is as unusable as none: marketPrimacyOverride would read it as "no
  // override" and the default (Tribune-first) order would refuse the Daily News original.
  if (MARKET_PRIMACY_OVERRIDES[String(row.criticName).toLowerCase().trim()] && !(show && (show.category || show.market) && show.openingDate)) return null;
  const same = (rows || []).filter((r) => r && r !== row && r.showId === row.showId && r.criticName && criticFileSlug(r.criticName) === slug && r.outletId && hasScore(r));
  if (!same.length) return null;
  // BRO-8904: the rebuild's stub rule (BRO-7327). A teaser primary yields to the one complete, scored secondary copy, so
  // the lane agrees with the rebuild about which copy counts. Same function the rebuild calls (findFullerSecondaryFile,
  // exactly one other copy, manual tiers honoured); the rows stand in for the show folder.
  const stubOf = (r, others) => {
    const byName = new Map(others.map((o) => [`${o.outletId}--${slug}.json`, o]));
    const own = `${r.outletId}--${slug}.json`;
    const hit = findFullerSecondaryFile('', own, r, { fileNames: [own, ...byName.keys()], show, readSecondary: (n) => byName.get(n) });
    return hit ? byName.get(hit).outletId : null;
  };
  const fuller = stubOf(row, same.filter((r) => r.outletId !== row.outletId));
  if (fuller) return fuller; // this row is the teaser: its complete copy is the review
  // The reverse: a complete secondary does not defer to a teaser original (the teaser itself comes down).
  for (const r of same) if (r.outletId !== row.outletId && stubOf(r, [row, ...same.filter((x) => x !== r && x.outletId !== r.outletId)]) === row.outletId) return null;
  const sameCriticOutlets = same.map((r) => r.outletId).filter((o) => !SYNDICATION_PORTAL_OUTLETS.includes(o));
  const primaries = getSyndicationPrimaries(row.criticName, row.outletId, { show, sameCriticOutlets });
  if (!primaries.length) return null;
  const hit = same.find((r) => r.outletId !== row.outletId && primaries.includes(r.outletId));
  return hit ? hit.outletId : null;
}

/**
 * The rows of `candidates` that are copies of a primary present in `rows`. A set, so callers filter by identity.
 */
function copiesWithPrimaryPresent(candidates, rows, opts = {}) {
  const out = new Map();
  for (const r of candidates || []) { const p = presentPrimaryOf(r, rows, opts); if (p) out.set(r, p); }
  return out;
}

module.exports = { presentPrimaryOf, copiesWithPrimaryPresent };
