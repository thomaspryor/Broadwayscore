/**
 * How a ScrollRow arrow is drawn (BRO-6843).
 *
 * 'shown': there is more to scroll that way.
 * 'absorbing': nothing left to scroll, but the arrow was tapped a moment ago.
 *   It turns invisible yet still catches taps, so a quick extra tap at the end of
 *   the row is ignored instead of falling through to the poster under it.
 *   PostHog: two visitors tapped "Scroll right" three times, the arrow hid
 *   after the second, and the third opened the last show by accident.
 * 'hidden': nothing to scroll and no recent tap; taps reach the poster.
 * @param {{ canScroll: boolean, recentlyTapped: boolean }} input
 * @returns {'shown' | 'absorbing' | 'hidden'}
 */
function scrollArrowState({ canScroll, recentlyTapped }) {
  if (canScroll) return 'shown';
  return recentlyTapped ? 'absorbing' : 'hidden';
}

/** How long an arrow keeps catching taps after its last tap. */
const SCROLL_ARROW_GRACE_MS = 800;

module.exports = { scrollArrowState, SCROLL_ARROW_GRACE_MS };
