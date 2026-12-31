'use strict';

/**
 * A human-cleared review whose text never judges the show it is filed under
 * (BRO-10401). The ensemble and the single-model fallback both read it and
 * agree, so asking again on the same text changes nothing, and a score it
 * already carries can only be another show's verdict.
 */

const { parkTextDerivedScore } = require('./stale-automated-text-verdict');
const { markRescoreComplete, stampTerminalScoringFailure } = require('./rescore-lifecycle');

/** Failure reason when the text gives no opinion of the show being scored. */
const NO_JUDGMENT_OF_SHOW = 'text_gives_no_opinion_of_this_show';

/**
 * Take the other show's score off, close the rescore request, and block a
 * retry until the text changes. The critic's own printed rating and a score a
 * person typed both stay. Mutates and returns data.
 */
function settleNoOpinionOfShow(data, at = new Date().toISOString()) {
  markRescoreComplete(data, at); // before parking: it retires the parked-score stamp
  if (data.humanReviewScore == null && !data._locked) parkTextDerivedScore(data, at);
  return stampTerminalScoringFailure(data, NO_JUDGMENT_OF_SHOW, at);
}

module.exports = { NO_JUDGMENT_OF_SHOW, settleNoOpinionOfShow };
