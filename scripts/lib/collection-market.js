'use strict';
/**
 * Which city a "critic-lists" collection covers (data/collections.json `market`,
 * BRO-10525). One table for the page (/collections/[slug]), its share card and
 * the daily list finder, so a London collection never matches a New York show,
 * asks for New York lists or prints Broadway labels.
 */
const COLLECTION_MARKETS = {
  'new-york': {
    /** Show categories a list entry may match, main stage first. */
    categories: ['broadway', 'off-broadway'],
    labels: { broadway: 'Broadway', 'off-broadway': 'Off-Broadway' },
    shortLabels: { broadway: 'BW', 'off-broadway': 'Off\u00a0BW' },
    place: 'New York',
    /** What the extractor is asked to look for, and what to skip. */
    listScope: 'New York theater (Broadway or Off-Broadway)',
    skipScope: 'London-only or regional-only lists',
    runScope: 'New York City (any borough)',
    /** Our own Top 5s: path after /best-of-<year>, and the name in the link. */
    ownBestOfPath: '',
    siteName: 'Broadway Scorecard',
    brandMarket: 'broadway',
  },
  london: {
    categories: ['west-end', 'off-west-end'],
    /** UK shows outside London: matched only when no London show has the title. */
    inFallback: s => s.category === 'regional' && /-uk$/.test(s.city || ''),
    labels: { 'west-end': 'West End', 'off-west-end': 'Off-West End' },
    shortLabels: { 'west-end': 'WE', 'off-west-end': 'Off\u00a0WE' },
    place: 'London',
    listScope: 'London or UK theatre (West End, Off-West End, or UK-wide lists that are mostly London shows)',
    skipScope: 'New York-only lists, lists covering one UK region outside London, Edinburgh Fringe-only lists',
    runScope: 'London, or elsewhere in the United Kingdom,',
    ownBestOfPath: '/west-end',
    siteName: 'West End Scorecard',
    brandMarket: 'west-end',
  },
};

const DEFAULT_MARKET = 'new-york';

/** The market table for a collection (or a market name). An unknown name throws: a typo must not fall back to New York. */
function collectionMarket(collectionOrName) {
  const name = (typeof collectionOrName === 'string' ? collectionOrName : collectionOrName && collectionOrName.market) || DEFAULT_MARKET;
  const m = Object.prototype.hasOwnProperty.call(COLLECTION_MARKETS, name) ? COLLECTION_MARKETS[name] : null;
  if (!m) throw new Error(`unknown collection market "${name}"`);
  return m;
}

module.exports = { COLLECTION_MARKETS, DEFAULT_MARKET, collectionMarket };
