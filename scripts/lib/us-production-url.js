'use strict';

const { inheritingPriorRuns, isUsVenueString, UK_MARKET_REGIONS, urlPathGuardTreatsShowAsUk, urlPathOppositeMarketIndicator, buildOutletRegionMap } = require('./cross-market-guard');
const { isStrictlyUkUrl } = require('./market-routing');
const { lookupOutletForHost } = require('./outlet-canonicalize');
const { isOfficialBroadwayTheater } = require('./broadway-theaters');

/**
 * Is this URL a UK outlet's? The outlet registry's region decides (dailymail.com, bbc.com,
 * britishtheatreguide.info); isStrictlyUkUrl covers unregistered .uk hosts. timeout.com is
 * shared by three editions, so its path names the edition.
 */
function isUkOutletPage(url, host, pathname) {
  if (isStrictlyUkUrl(url)) return true;
  if (host === 'timeout.com') return /^\/(?:london|uk)(?:\/|$)/i.test(pathname);
  const outletId = lookupOutletForHost(host);
  return !!outletId && UK_MARKET_REGIONS.has(regionMap()[outletId]);
}

let _regionMap = null;
function regionMap() {
  if (!_regionMap) _regionMap = buildOutletRegionMap(require('../../data/outlet-registry.json'));
  return _regionMap;
}

// BroadwayWorld files a city's reviews under /<edition>/article/. A UK staging is never reviewed by its Chicago or
// Sydney edition; the UK tours of Heathers and Dirty Dancing were handed both (BRO-10446). The plain /article/ path is no evidence.
const BWW_UK_EDITIONS = new Set(['westend', 'uk', 'uk-regional', 'scotland', 'ireland', 'wales', 'bwwopera', 'bwwclassical', 'bwwdance', 'streaming', 'off-west-end']);
function isOverseasBwwEdition(pathname) {
  const m = pathname.toLowerCase().match(/^\/([a-z-]+)\/article\//);
  return !!m && !BWW_UK_EDITIONS.has(m[1]);
}

/**
 * BRO-9180: is this URL about a US production although the show plays in the UK?
 * True only when all three hold: the show is a UK production, the host is not a UK
 * outlet (UK critics write "...arrives-from-broadway" about the London run), and the
 * path carries a Broadway/tour indicator once the show's own title is masked.
 * Dirty Dancing's UK tour was handed three New York news items about the 2027 Broadway
 * run, and the zero-reviews alarm counted them as its press slate.
 * Never true when a declared US prior run's reviews are inherited. BroadwayWorld's name is
 * no evidence, as in rebuild's URL-path guard; only its city edition is read.
 *
 * @param {{category?: string, venue?: string, title?: string, priorRuns?: Array}} show
 * @param {string} url
 * @returns {boolean}
 */
function isUsProductionUrlForUkShow(show, url) {
  if (!show || !url || !urlPathGuardTreatsShowAsUk(show.category, show.venue)) return false;
  let parsed;
  try { parsed = new URL(url); } catch { return false; }
  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  if (isUkOutletPage(url, host, parsed.pathname)) return false;
  if ((inheritingPriorRuns(show.priorRuns) || []).some((r) => r && r.venue && (isUsVenueString(r.venue) || isOfficialBroadwayTheater(r.venue)))) return false;
  if (host === 'broadwayworld.com' || host.endsWith('.broadwayworld.com')) return !(inheritingPriorRuns(show.priorRuns) || []).length && isOverseasBwwEdition(parsed.pathname);
  // "/dirty-dancing-broadway.html" ends the slug at the extension, not at a delimiter.
  const urlPath = `${parsed.pathname.toLowerCase().replace(/\.(?:html?|php|aspx?)$/, '').replace(/\/+$/, '')}/`;
  // "...-london-broadway" names both cities, so it can be the London run's own review.
  if (/[^a-z](?:london|west-?end)[^a-z]/.test(urlPath)) return false;
  return urlPathOppositeMarketIndicator({ urlPath, oppositeMarket: 'us', showTitle: show.title });
}

module.exports = { isUsProductionUrlForUkShow };
