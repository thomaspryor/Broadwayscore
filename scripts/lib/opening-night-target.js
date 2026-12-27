'use strict';

/**
 * Which shows the opening-night checklist picks up on its own
 * (opening-night-checklist.js). Pure.
 */

const WINDOW_MS = 2 * 24 * 60 * 60 * 1000;

function isWithinTwoDays(openingDate, now) {
  if (!openingDate) return false;
  const diff = Math.abs(new Date(openingDate).getTime() - now.getTime());
  return diff <= WINDOW_MS;
}

/**
 * A show opening within two days, except a national tour: its openingDate is
 * its first stop, not a press night, so no BWW/DTLI roundup is coming and stub
 * remediation would chase nothing (BRO-4724). --show still checks one by hand.
 */
function isOpeningNightTarget(show, now) {
  return !!show && show.category !== 'tour' && isWithinTwoDays(show.openingDate, now);
}

/** Epoch ms after which the checklist stops looking at the show, or null without a usable opening date. */
function windowClosesAt(show) {
  const t = Date.parse(show && show.openingDate);
  return Number.isFinite(t) ? t + WINDOW_MS : null;
}

module.exports = { windowClosesAt, isWithinTwoDays, isOpeningNightTarget };
