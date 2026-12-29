'use strict';

/**
 * Local (non-transfer) shows, e.g. Chicago productions from theatreinchicago.com
 * (BRO-6518). They live in shows.json as category/market 'regional' so score,
 * review and show-page code works unchanged, but they must NOT appear on the
 * homepage, the Pre-Broadway shelf (/browse/pre-broadway-out-of-town-shows),
 * Broadway / West End browse pages, or the main search index (the header
 * search still finds the live ones, ranked last: BRO-10282). They show
 * only on their own show pages and the city hub (/tours/<city>).
 *
 * Mirror: src/lib/local-market.ts (tests/unit/local-market.test.ts pins parity).
 */

/** discoverySource values that mark a show as local-only even without the field. */
const LOCAL_DISCOVERY_SOURCES = Object.values(require('../../data/city-hubs.json').hubs).map((h) => h.discoverySource);

function isLocalOnlyShow(show) {
  if (!show) return false;
  // BRO-10282: an explicit false wins. A Broadway-bound tryout found by a city feed (The Interestings) is not local.
  if (show.localOnly === false) return false;
  return show.localOnly === true || LOCAL_DISCOVERY_SOURCES.includes(show.discoverySource);
}

module.exports = { isLocalOnlyShow, LOCAL_DISCOVERY_SOURCES };
