'use strict';
/**
 * Where an Off-Off-Broadway show appears on the /off-broadway list (BRO-9209, owner 2026-12-11).
 * 'default': listed as usual (not Off-Off-Broadway, or it has a critic score).
 * 'toggle':  listed only when the visitor turns on the Off-Off-Bway pill (1+ critic review or an
 *            audience grade, but no critic score yet).
 * 'hidden':  never listed; still on its show page and in search.
 * @param {{offOffBroadway?: boolean, hasCriticScore?: boolean, reviewCount?: number, hasAudienceScore?: boolean}} s
 * @returns {'default'|'toggle'|'hidden'}
 */
function oobListingTier({ offOffBroadway, hasCriticScore, reviewCount, hasAudienceScore }) {
  if (!offOffBroadway || hasCriticScore) return 'default';
  if ((reviewCount || 0) >= 1 || hasAudienceScore) return 'toggle';
  return 'hidden';
}

/**
 * Closed-show archive (off-broadway-archive.json) keeps a show short of its review minimum only when
 * it is Off-Off-Broadway and in the 'toggle' tier, so the page can list it behind the pill.
 * @param {{offOffBroadway: boolean, reviewCount: number, hasAudienceScore: boolean}} facts
 */
function keepClosedOobInArchive(facts) {
  return !!facts.offOffBroadway && oobListingTier({ ...facts, hasCriticScore: false }) === 'toggle';
}

module.exports = { oobListingTier, keepClosedOobInArchive };
