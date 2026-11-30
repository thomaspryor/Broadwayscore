/**
 * The TodayTix ticket-link rule every page and card reads (BRO-8535). Pure;
 * src/lib/data-tour-schedule.ts withTodayTixTicketLinks feeds it the build's
 * tour-tickets.json data, and is applied where computed shows are made
 * (data-core getAllShows, show-render renderFromSlice) so cards, guides,
 * compare and JSON-LD see the same links as the show page.
 *
 * - Tour: the TodayTix link for the stop playing now or next replaces the
 *   tour's own TodayTix link, which points at one fixed city (Jersey Boys'
 *   pointed at the NYC listing); the tour's other links stay.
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
function mergeTodayTixLinks(show, stopLinks, regional) {
  if (show.status === 'closed') return show;
  const own = show.ticketLinks || [];
  if (show.category === 'tour') {
    if (!stopLinks || !stopLinks.length) return show;
    return { ...show, ticketLinks: [...stopLinks, ...own.filter(l => l.platform !== 'TodayTix')] };
  }
  if (!regional || regional.onSale !== true || !regional.url) return show;
  if (own.some(l => l.platform === 'TodayTix')) return show;
  return { ...show, ticketLinks: [{ platform: 'TodayTix', url: regional.url }, ...own] };
}

module.exports = { mergeTodayTixLinks };
