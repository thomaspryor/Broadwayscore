/**
 * BRO-9775: an undated review on a site that launched after the show closed is
 * a review of some later production.
 *
 * The date guard (date-guard.js) needs a date, so undated revival reviews stayed
 * counted on old productions (a 2023 H.M.S. Pinafore on hms-pinafore-1976).
 * Only sites whose own archive cannot predate them belong here: never a newspaper
 * or magazine with a digitised back catalogue. Year = first year of publication;
 * when unsure use an EARLIER year, which only makes the guard abstain more.
 * Keys are a hostname, or hostname/first-path-segment. The URL is read only for which
 * site published the page, never for a title or date.
 * The flag does not release itself; wrongProductionManualClear does.
 */
const SITE_LAUNCH_YEAR = {
  'theatermania.com': 1999,
  'whatsonstage.com': 1996,
  'broadwayworld.com': 2003,
  'theaterscene.net': 2002,
  'theartsdesk.com': 2009,
  'timeout.com/newyork': 1995, // New York pages only: the London magazine dates from 1968
  'curtainup.com': 1996,
  'britishtheatreguide.info': 1997,
  'talkinbroadway.com': 1997,
  'newyorktheatreguide.com': 2003,
  'stagebuddy.com': 2011,
  'nystagereview.com': 2017,
  'theatrely.com': 2020,
  'exeuntmagazine.com': 2010,
};

/**
 * @param {{ url: string|null, show: object }} args
 * @returns {{ flag: boolean, site?: string, launchYear?: number, closingYear?: number }}
 */
function evaluateSiteLaunchGuard({ url, show }) {
  const none = { flag: false };
  if (!url || !show || !/^\d{4}/.test(String(show.closingDate || ''))) return none;
  // An earlier or later run declared as the same production may be what the site reviewed.
  if ((show.priorRuns || []).length || (show.tourLegs || []).length) return none;
  let host, section;
  try {
    const u = new URL(url);
    host = u.hostname.toLowerCase().replace(/^www\./, '');
    section = `${host}/${u.pathname.split('/')[1].toLowerCase()}`;
  } catch { return none; }
  const site = [section, host].find((k) => Object.hasOwn(SITE_LAUNCH_YEAR, k));
  const launchYear = site && SITE_LAUNCH_YEAR[site];
  const closingYear = Number(String(show.closingDate).slice(0, 4));
  if (!launchYear || closingYear >= launchYear) return none;
  return { flag: true, site, launchYear, closingYear };
}

module.exports = { evaluateSiteLaunchGuard, SITE_LAUNCH_YEAR };
