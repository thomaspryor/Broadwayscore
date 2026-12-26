'use strict';
/**
 * BRO-9400 (owner 2026-12-15: nothing in the data pipeline waits for a person). A missing production found in
 * zero-result searches (posthog-friction-analyzer.js) is handed to add-requested-show.yml, which adds a New York
 * production from its Playbill page by itself, instead of a parked card asking a person to add it. Playbill covers
 * New York only, so West End and unknown-market finds keep the card.
 */
const AUTO_ADD_MARKETS = new Set(['broadway', 'off-broadway']);

function missingShowRoute(show) {
  const market = String((show && show.market) || '').toLowerCase().trim();
  if (!show || !String(show.canonical_title || '').trim()) return 'card';
  return AUTO_ADD_MARKETS.has(market) ? 'dispatch' : 'card';
}

// Dispatch inputs for add-requested-show.yml. origin=friction makes "no source confirms it" a green, expected answer
// there: the next weekly scan finds the same search again while readers still search for it. market keeps the add to
// the production readers searched for (a same-title show in another market is refused).
function addRequestInputs(show) {
  return { title: String(show.canonical_title).trim(), venue_hint: '', origin: 'friction', market: String(show.market).toLowerCase().trim() };
}

// Separate caps per run: automatic adds are retried every week (a dispatch files no card, so nothing remembers the
// search), and must not use up the card slots West End and unknown-market finds need.
const MISSING_SHOW_CAPS = { card: 3, dispatch: 5 };
function atMissingShowCap(route, counts) {
  return route === 'dispatch' ? counts.dispatch >= MISSING_SHOW_CAPS.dispatch : counts.card >= MISSING_SHOW_CAPS.card;
}

module.exports = { missingShowRoute, addRequestInputs, atMissingShowCap, MISSING_SHOW_CAPS, AUTO_ADD_MARKETS };
