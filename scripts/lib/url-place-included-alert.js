'use strict';
/**
 * BRO-8449: worker-card decisions for scripts/audit-url-place-included.js --alert. Pure.
 *   url-place-included:unjudged      included reviews whose url names another place and that no
 *                                    fresh content verdict has judged (queue: reverify --url-place)
 *   url-place-included:contradicted  a fresh verdict says "right production" but the url names
 *                                    another place; read the review, then fix or ack it
 * Rows are file paths, outlet ids and place names only, never review text.
 */
const { buildAuditAlert } = require('./audit-alert');

const UNJUDGED_KEY = 'url-place-included:unjudged';
const CONTRADICTED_KEY = 'url-place-included:contradicted';
const DONE = 'Done when node scripts/audit-url-place-included.js --strict exits 0.';

const row = (h) => `${h.showId}/${h.file}: url names ${h.place.replace(/-/g, ' ')}`;

/** @param {{unjudged:object[], contradicted:object[]}} out */
function decideUrlPlaceAlerts(out) {
  // Pending rows (inside the 48h grace, BRO-9323) are neither failures nor clean: with only pending rows
  // left, leave an open unjudged card alone instead of resolving it ("every hit has a verdict" would be false).
  const holdUnjudged = !(out.unjudged || []).length && (out.pending || 0) > 0;
  // BRO-9606: the same for a row the model vote has not reached yet (36 h).
  const holdContradicted = !(out.contradicted || []).length && (out.awaitingVote || 0) > 0;
  return [
    ...(holdUnjudged ? [] : [buildAuditAlert({
      conditionKey: UNJUDGED_KEY,
      rows: (out.unjudged || []).map(row),
      title: (n) => `${n} included review${n === 1 ? '' : 's'} whose url names another place have no fresh content verdict`,
      intro: 'These included reviews have a url path that stages the show outside its home market (a tour or regional house), and the content verifier has not judged the stored text (no verdict, or one on an older copy).',
      hint: `Run node scripts/reverify-stale-cv-promoted.js --url-place (the weekly workflow does this); a tour or regional verdict then excludes the review at the next rebuild. ${DONE}`,
      resolveReason: 'every url-place hit has a fresh verdict',
    })]),
    ...(holdContradicted ? [] : [buildAuditAlert({
      conditionKey: CONTRADICTED_KEY,
      rows: (out.contradicted || []).map(row),
      title: (n) => `${n} included review${n === 1 ? '' : 's'} whose url names another place are still unsettled 36 hours on`,
      intro: 'Either the content verifier called these the right production while the url path stages the show somewhere else, or the weekly drain got a verdict it would not store on its own (low-confidence "another production", BRO-9323). The three-model vote (settle-live-wrong-production.js, every 6 hours) should have ruled on each by now.',
      hint: `First find why the vote did not rule (its lines in the latest enrich-reviews.yml run) and fix that. If it cannot, read each whole article. Another production: set wrongProduction via a pending-fix plan (node scripts/new-fix-plan.js --review-edit=...). Same production: add "<show>/<file>": {"why": "<why>", "url": "<the review's current url>"} to data/audit/url-place-judged.json (the url binds the ack to this article; a re-scraped different url re-opens it). ${DONE}`,
      resolveReason: 'no included url-place review contradicts its verdict',
    })]),
  ];
}

module.exports = { decideUrlPlaceAlerts, UNJUDGED_KEY, CONTRADICTED_KEY };
