/**
 * Label for the show hero's watchlist toggle (BRO-3683, BRO-9795).
 *
 * The button must never offer something the visitor can't do:
 *  - a running show they already rated: "See it again", not "Want to See";
 *  - a closed show: "Wish I'd seen it". Nobody can go any more, but people do
 *    save closed shows, so the button stays and only its words change;
 *  - a closed show they already rated: no button (null). They saw it and it is
 *    gone, so neither wording is true.
 * A saved show always reads "On your list", so it can be taken off again.
 */
export type WatchlistCtaLabel = 'On your list' | 'See it again' | 'Want to See' | 'Wish I’d seen it';

export function getWatchlistCtaLabel(state: {
  onWatchlist: boolean;
  hasRating: boolean;
  isClosed: boolean;
}): WatchlistCtaLabel | null {
  if (state.onWatchlist) return 'On your list';
  if (state.isClosed) return state.hasRating ? null : 'Wish I’d seen it';
  return state.hasRating ? 'See it again' : 'Want to See';
}
