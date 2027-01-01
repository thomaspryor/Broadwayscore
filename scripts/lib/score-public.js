'use strict';
/**
 * A show whose page already prints its Critic Score although it has fewer reviews than the market minimum (the score was
 * public before the minimum rose, see coverage-floor.js). Lists must print the same number instead of TBD (BRO-10437).
 * The website build marks these shows `scorePublic` in src/lib/compute-one-show.ts; this is the same decision for the
 * files the prebuild scripts write. Display only: rankings and "best of" lists keep the review minimum.
 */
const { buildMobileCriticScore } = require('./mobile-critic-score');
const { coverageFloorOptsForShow } = require('./coverage-floor-inputs');
const { shouldHideReviews } = require('./should-hide-reviews');

/** @returns {number | null} the score the show page prints below the minimum, or null when there is none */
function publicScoreBelowMinimum(show, showReviews, outletRegistry, floorInputs) {
  if (shouldHideReviews(show) || show.status === 'announced') return null;
  const built = buildMobileCriticScore(show, showReviews || [], outletRegistry, coverageFloorOptsForShow(floorInputs, show));
  return built && built.pq && !built.q ? built.s : null;
}

module.exports = { publicScoreBelowMinimum };
