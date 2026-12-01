// Shared deterministic outlet and critic matching for submission validation.
const fs = require('fs');
const { lookupOutletForHost } = require('./outlet-canonicalize.js');
const { resolveOutletFromUrlIfPathInformed } = require('./review-normalization.js');

function createSubmissionMatching(outletRegistryPath, criticRegistryPath) {
// Host -> registered outlet, exact or parent domain (newspaper.dailymail.com
// -> daily-mail). Delegates to the same lookupOutletForHost the ingest step
// uses (scripts/ingest-review-from-url.js), so validation and ingest can never
// disagree about which outlet a URL belongs to.
function findMatchingOutletByDomain(url) {
  let outletId;
  try {
    // Path-informed edition splits (timeout.com/london vs /newyork) first —
    // lookupOutletForHost only ever sees a bare hostname and would otherwise
    // report a shared host as unresolvable (BRO-4153).
    const pathResolved = resolveOutletFromUrlIfPathInformed(url);
    outletId = pathResolved ? pathResolved.outletId : lookupOutletForHost(new URL(url).hostname);
  } catch {
    return null;
  }
  if (!outletId) return null;
  try {
    const registryData = JSON.parse(fs.readFileSync(outletRegistryPath, 'utf-8'));
    const o = (registryData.outlets || registryData)[outletId] || {};
    return { id: outletId, displayName: o.displayName || outletId, tier: o.tier };
  } catch {
    return { id: outletId, displayName: outletId, tier: undefined };
  }
}

// Loaded once at module load — critic id/displayName -> registry entry
// (knownOutlets, totalReviews, etc.), used to corroborate a submitter-
// provided critic name against an outlet match.
const CRITIC_REGISTRY = (() => {
  try {
    const data = JSON.parse(fs.readFileSync(criticRegistryPath, 'utf-8'));
    return data.critics || data;
  } catch (err) {
    console.error('Could not load critic-registry.json for critic matching (non-fatal):', err.message);
    return {};
  }
})();

/**
 * Find a registered critic matching a submitter-provided name — exact match
 * on the registry id (slug) or displayName, case-insensitive.
 */
function findMatchingCritic(criticName) {
  if (!criticName) return null;
  const normalized = criticName.toLowerCase().trim();
  const slug = normalized.replace(/\s+/g, '-');
  for (const [id, c] of Object.entries(CRITIC_REGISTRY)) {
    if (id.toLowerCase() === slug || (c.displayName || '').toLowerCase() === normalized) {
      return { id, ...c };
    }
  }
  return null;
}

return { findMatchingOutletByDomain, findMatchingCritic };
}
module.exports = { createSubmissionMatching };
