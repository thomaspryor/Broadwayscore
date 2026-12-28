'use strict';

const { UK_SERP_REGIONS, US_SERP_REGIONS } = require('./outlet-region-map');

// Census evidence for outlets that regularly cover Off-Broadway.
const OFF_BROADWAY_CENSUS_OUTLETS = new Set(['off-off-online', 'front-row-center', 'stageandcinema', 'tv-and-city']);

function selectRegistryOutlets(registry, category) {
  const UK_REGIONS = UK_SERP_REGIONS;
  const US_REGIONS = US_SERP_REGIONS;
  const outletsIn = registry.outlets || {};
  const out = [];
  const isWE = category === 'west-end' || category === 'off-west-end';
  for (const [id, info] of Object.entries(outletsIn)) {
    const isLondonRegion = UK_REGIONS.has(info.region);
    const isUSRegion = US_REGIONS.has(info.region);
    const isDual = !!info.isDualMarket;
    const tier = info.tier || 3;
    let include;
    if (isWE) {
      include = isLondonRegion || isDual;
    } else {
      // Broadway / off-broadway: tier 1+2 always; tier 3 with
      // a US region, dual-market flag, or Off-Broadway census evidence.
      include = tier <= 2 || isUSRegion || isDual ||
        (category === 'off-broadway' && OFF_BROADWAY_CENSUS_OUTLETS.has(id));
      // Exclude London-only outlets even at tier 1+2 (e.g. Standard).
      if (include && isLondonRegion && !isDual) include = false;
    }
    if (!include) continue;
    out.push({
      id,
      name: info.displayName || id,
      domain: info.domain || null,
      critics: info.defaultCritics || (info.defaultCritic ? [info.defaultCritic] : []),
      // Registry defaults are vetted bylines (see lib/gather-default-critic.js),
      // except at a multiAuthor outlet, whose default is never stamped blind
      // (same rule as saveReview's shouldFillDefaultCritic promotion).
      criticsAreDefaults: info.multiAuthor !== true,
      tier,
      region: info.region || null,
      isDualMarket: isDual,
    });
  }
  // Keep census outlets near the front of tier 3 before the SERP budget runs out.
  out.sort((a, b) => (a.tier - b.tier) ||
    (category === 'off-broadway' && a.tier === 3
      ? Number(OFF_BROADWAY_CENSUS_OUTLETS.has(b.id)) - Number(OFF_BROADWAY_CENSUS_OUTLETS.has(a.id)) : 0) ||
    a.name.localeCompare(b.name));
  return out;
}

module.exports = { selectRegistryOutlets };
