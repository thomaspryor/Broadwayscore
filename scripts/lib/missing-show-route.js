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

// Dispatch inputs for add-requested-show.yml. origin=friction makes a refusal a green, expected answer there:
// the next weekly scan finds the same search again while readers still search for it.
function addRequestInputs(show) {
  return { title: String(show.canonical_title).trim(), venue_hint: '', origin: 'friction' };
}

module.exports = { missingShowRoute, addRequestInputs, AUTO_ADD_MARKETS };
