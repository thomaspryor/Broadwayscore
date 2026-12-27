/**
 * The TodayTix ticket-link rule every page and card reads (BRO-8535). Pure;
 * src/lib/data-tour-schedule.ts withTodayTixTicketLinks feeds it the build's
 * tour-tickets.json data, and is applied where computed shows are made
 * (data-core getAllShows, show-render renderFromSlice) so cards, guides,
 * compare and JSON-LD see the same links as the show page.
 *
 * - Tour: only the TodayTix link for the stop playing now or next is shown.
 *   The tour's own TodayTix links point at one fixed city (Jersey Boys' tour
 *   carried the NYC Broadway listing) and are dropped, with or without a stop
 *   link; its other links stay. Same rule at the source:
 *   scripts/lib/ticket-link-discovery.js isFixedCityTodayTixForTour.
 * - Any other show with an on-sale TodayTix listing matched to its own
 *   production (regional: scripts/lib/todaytix-tour-tickets.js
 *   matchRegionalTickets) and no curated TodayTix link of its own: the listing
 *   is added first (replacing a SERP-found TodayTix link).
 * Closed shows, and shows with nothing to add, come back unchanged (same object).
 *
 * @param {{ status?: string, category?: string, ticketLinks?: Array<{platform: string, url: string, source?: string}> }} show
 * @param {Array<{platform: string, url: string}>} stopLinks tour: the current/next stop's links
 * @param {{ url: string, onSale: boolean } | undefined} regional matched listing
 */
function mergeTodayTixLinks(show, stopLinks, regional) {
  if (show.status === 'closed') return show;
  const own = show.ticketLinks || [];
  if (show.category === 'tour') {
    // A tour's own TodayTix link points at one fixed city (Jersey Boys' at the
    // NYC Broadway listing, the Bodyguard's at DC): wrong for every other stop,
    // so only the current/next stop's link is shown (getTourTicketLinks rule).
    const keep = own.filter(l => l.platform !== 'TodayTix');
    const next = [...(stopLinks || []), ...keep];
    return keep.length === own.length && !(stopLinks || []).length ? show : { ...show, ticketLinks: next };
  }
  if (!regional || regional.onSale !== true || !regional.url) return show;
  // A curated TodayTix link wins; a SERP-found one (source 'serp-fallback',
  // lower confidence) gives way to the listing matched to this production.
  const ownTT = own.filter(l => l.platform === 'TodayTix');
  if (ownTT.some(l => l.source !== 'serp-fallback')) return show;
  return { ...show, ticketLinks: [{ platform: 'TodayTix', url: regional.url }, ...own.filter(l => l.platform !== 'TodayTix')] };
}

module.exports = { mergeTodayTixLinks };
