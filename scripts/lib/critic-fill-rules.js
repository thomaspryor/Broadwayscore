/**
 * Shared predicate for "should we auto-fill criticName from outlet-registry.defaultCritic?"
 *
 * Pure function. No I/O. Single source of truth so all 4 consumers
 * (rebuild fill-in, rebuild fingerprint-swap, gather-time promotion, admin-ingest)
 * apply the same rule.
 *
 * The Recs / Celebrity Autobiography 2026-05-20 incident was caused by The Recs
 * having defaultCritic="Erin Muldoon" while bylines actually rotate (the review
 * was by Randall David Cook). Setting outlet-registry.outlets[id].multiAuthor=true
 * suppresses the auto-fill so the source byline (or "Unknown") wins.
 *
 * @param {{defaultCritic?: string, multiAuthor?: boolean} | null | undefined} outletEntry
 * @returns {boolean} true iff the caller should fill criticName from outletEntry.defaultCritic
 */
function shouldFillDefaultCritic(outletEntry) {
  if (!outletEntry) return false;
  if (!outletEntry.defaultCritic) return false;
  if (outletEntry.multiAuthor === true) return false;
  return true;
}

/**
 * True when a stored byline names nobody, so an outlet's defaultCritic may stand in (BRO-9989).
 * A byline that is only the outlet's own name counts: the published row would drop it to null anyway.
 *
 * @param {string|null|undefined} criticName
 * @param {boolean} isPlaceholder the caller's placeholder test (critic-display-name's isPlaceholderCritic)
 */
function needsDefaultCriticFill(criticName, isPlaceholder) {
  const crit = String(criticName || '').trim().toLowerCase();
  return !crit || crit === 'unknown' || crit === 'unnamed' || isPlaceholder === true;
}

/**
 * The critic a row will be published under: the stored name, or the single-critic
 * outlet's defaultCritic when the file names nobody. The known-syndication rule
 * runs before the rebuild fills that name, so it must ask here (BRO-10476: a
 * nameless BWW copy on Tim Teeman's own site was counted beside his Daily Beast one).
 */
function publishedCritic(criticName, outletEntry, isPlaceholder) {
  return needsDefaultCriticFill(criticName, isPlaceholder) && shouldFillDefaultCritic(outletEntry)
    ? outletEntry.defaultCritic
    : criticName;
}

module.exports = { shouldFillDefaultCritic, needsDefaultCriticFill, publishedCritic };
