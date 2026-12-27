'use strict';

const { isLondonMarket } = require('./venue-classification');
const { isUkTourVenue } = require('./market-label');

/**
 * What production the contamination adjudicator (adjudicate-review-queue.js)
 * should expect for a show's category, and which productions count as wrong.
 * Extracted so the per-category wording is testable (BRO-4211): before the
 * `tour` case, a national-tour show fell through to "Broadway" and every tour
 * review in the queue was judged a wrong-market national-tour review.
 */
function adjudicationExpectation(category, venue) {
  // A UK tour is filed as regional at its first theatre, but its reviews come from every stop (BRO-10023).
  if (category === 'regional' && isUkTourVenue(venue)) {
    return {
      expectedType: 'UK tour',
      contextNote: 'The canonical production is one touring production playing one UK or Irish town after another; a review of ANY stop is a review of it. Background mentions of an earlier West End or Broadway run are NOT evidence this review is ABOUT that run. Only mark "wrong-market" when the review\'s own opinion-bearing content (the critic\'s actual assessment) is evaluating a performance the critic attended at a non-touring staging.',
      wrongTypes: 'a West End or Broadway sit-down run, a US or other overseas production, a different UK tour of the same title, a separate regional or amateur staging, or a film/TV adaptation',
    };
  }
  if (category === 'regional') {
    return {
      expectedType: 'regional (Broadway-feeder)',
      contextNote: `The canonical production is the professional regional-theater run at ${venue || 'the named regional venue'}. References to a pre-Broadway tryout describe this very production; an out-of-town dateline is correct. Background mentions of an earlier Broadway run, a later Broadway transfer or a future tour are NOT evidence this review is ABOUT another production. Only mark "wrong-market" when the review's own opinion-bearing content (the critic's actual assessment) evaluates a different production or venue, rather than this regional run.`,
      wrongTypes: 'a Broadway or West End production, a national tour, a staging at a different regional venue, a prior year/season production, coverage of a later Broadway transfer rather than this regional run, or a film/TV adaptation or streaming special',
    };
  }
  if (category === 'tour') {
    return {
      expectedType: 'national tour',
      contextNote: 'Background mentions of the original Broadway run, its cast or its New York reviews are NOT evidence this review is ABOUT the Broadway production — tour reviews routinely compare with Broadway. Only mark "wrong-market" when the review\'s own opinion-bearing content (the critic\'s actual assessment) is evaluating a performance the critic attended in New York or at a non-touring staging.',
      wrongTypes: 'the original Broadway run in New York, a West End or UK production, a regional or community theatre staging, a pre-Broadway tryout, or a film/TV adaptation',
    };
  }
  const expectedType = category === 'off-broadway' ? 'Off-Broadway'
    : category === 'west-end' ? 'West End'
    : category === 'off-west-end' ? 'Off-West End'
    : 'Broadway';
  const wrongTypes = category === 'off-broadway'
    ? 'national tour, regional theater, film/TV adaptation, streaming special, or a BROADWAY (not Off-Broadway) production'
    : isLondonMarket(category)
    ? 'national tour, regional theater, film/TV adaptation, streaming special, or a Broadway/Off-Broadway (not West End) production'
    : 'national tour, regional theater, pre-Broadway tryout, film/TV adaptation, streaming special';
  const contextNote = `A FORWARD-LOOKING mention of a future tour ("before it embarks on a national tour", "which will then transfer to...", "ahead of its upcoming tour") is NOT evidence this review is ABOUT a tour production — it is background context in a review of the CURRENT ${expectedType} run. Only mark "wrong-market" when the review's own opinion-bearing content (the critic's actual assessment) is evaluating a performance the critic attended at a different venue/production — not when it merely name-checks a later tour in passing.`;
  return { expectedType, wrongTypes, contextNote };
}

module.exports = { adjudicationExpectation };
