'use strict';

const { inheritingPriorRuns, isUsVenueString, urlPathGuardTreatsShowAsUk, urlPathOppositeMarketIndicator } = require('./cross-market-guard');
const { isStrictlyUkUrl } = require('./market-routing');

/** UK outlets on a .com host that isStrictlyUkUrl does not know as UK-only. */
const UK_OUTLET_COM_HOSTS = ['thetimes.com', 'theguardian.com', 'theartsdesk.com', 'whatsonstage.com', 'westendtheatre.com', 'londontheatre1.com'];

/**
 * BRO-9180: is this URL about a US production although the show plays in the UK?
 * True only when all three hold: the show is a UK production, the host is not a UK
 * outlet (UK critics write "...arrives-from-broadway" about the London run), and the
 * path carries a Broadway/tour indicator once the show's own title is masked.
 * Dirty Dancing's UK tour was handed three New York news items about the 2027 Broadway
 * run, and the zero-reviews alarm counted them as its press slate.
 * Never true when a declared US prior run's reviews are inherited. BroadwayWorld is
 * skipped (outlet name, not a production), as in rebuild's URL-path guard.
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
  if (host === 'broadwayworld.com' || host.endsWith('.broadwayworld.com')) return false;
  if (isStrictlyUkUrl(url) || UK_OUTLET_COM_HOSTS.some((d) => host === d || host.endsWith(`.${d}`))) return false;
  if ((inheritingPriorRuns(show.priorRuns) || []).some((r) => isUsVenueString(r && r.venue))) return false;
  // "/dirty-dancing-broadway.html" ends the slug at the extension, not at a delimiter.
  const urlPath = `${parsed.pathname.toLowerCase().replace(/\.(?:html?|php|aspx?)$/, '').replace(/\/+$/, '')}/`;
  return urlPathOppositeMarketIndicator({ urlPath, oppositeMarket: 'us', showTitle: show.title });
}

module.exports = { isUsProductionUrlForUkShow };
