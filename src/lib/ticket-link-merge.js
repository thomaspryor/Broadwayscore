/**
 * The TodayTix ticket-link rule every page and card reads (BRO-8535). Pure;
 * src/lib/data-tour-schedule.ts withTodayTixTicketLinks feeds it the build's
 * tour-tickets.json data, and is applied where computed shows are made
 * (data-core getAllShows, show-render renderFromSlice) so cards, guides,
 * compare and JSON-LD see the same links as the show page.
 *
 * - Tour: the TodayTix link for the stop playing now or next replaces the
 *   tour's own TodayTix link, which points at one fixed city; the tour's other
 *   links stay. An own TodayTix link in New York or London (the Broadway/West
 *   End listing; Jersey Boys' tour carried /nyc/shows/6-jersey-boys) is dropped
 *   even with no stop link. Same rule at the source:
 *   scripts/lib/ticket-link-discovery.js isHomeMetroTodayTixForAwayShow.
 * - Any other show with an on-sale TodayTix listing matched to its own
 *   production (regional: scripts/lib/todaytix-tour-tickets.js
 *   matchRegionalTickets) and no TodayTix link of its own: the listing is
 *   added first.
 * Closed shows, and shows with nothing to add, come back unchanged (same object).
 *
 * @param {{ status?: string, category?: string, ticketLinks?: Array<{platform: string, url: string}> }} show
 * @param {Array<{platform: string, url: string}>} stopLinks tour: the current/next stop's links
 * @param {{ url: string, onSale: boolean } | undefined} regional matched listing
 */
const HOME_METRO_TODAYTIX = /^https?:\/\/(www\.)?todaytix\.com\/(nyc|london)\//i;

function mergeTodayTixLinks(show, stopLinks, regional) {
  if (show.status === 'closed') return show;
  const own = show.ticketLinks || [];
  if (show.category === 'tour') {
    // A tour's own TodayTix link in New York or London is the Broadway/West End
    // listing (jersey-boys-tour-2026 -> /nyc/shows/6-jersey-boys): never a tour stop.
    const keep = own.filter(l => !(l.platform === 'TodayTix' && HOME_METRO_TODAYTIX.test(String(l.url || ''))));
    if (stopLinks && stopLinks.length) {
      return { ...show, ticketLinks: [...stopLinks, ...keep.filter(l => l.platform !== 'TodayTix')] };
    }
    return keep.length === own.length ? show : { ...show, ticketLinks: keep };
  }
  if (!regional || regional.onSale !== true || !regional.url) return show;
  if (own.some(l => l.platform === 'TodayTix')) return show;
  return { ...show, ticketLinks: [{ platform: 'TodayTix', url: regional.url }, ...own] };
}

module.exports = { mergeTodayTixLinks };
