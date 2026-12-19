'use strict';

const { starBandBounds } = require('./star-band-bounds');
const { detectBandFromReviewFile } = require('./star-reliability');

// Ensemble bucket ranges. A one-point contact at 70 is not sufficient to
// describe a three-star review as positive (the motivating 3/5 case).
const ranges = { negative: [0, 54], mixed: [55, 69], positive: [70, 82], rave: [83, 100] };
function constrainStarVerdict(verdict, rating) {
  const band = starBandBounds(rating);
  if (!band || !ranges[verdict]) return verdict;
  const overlap = ([lo, hi]) => Math.min(hi, band[1]) - Math.max(lo, band[0]) + 1;
  if (overlap(ranges[verdict]) >= 2) return verdict;
  const order = Object.keys(ranges);
  return order.filter(v => overlap(ranges[v]) >= 2)
    .sort((a, b) => Math.abs(order.indexOf(a) - order.indexOf(verdict)) - Math.abs(order.indexOf(b) - order.indexOf(verdict)))[0] || verdict;
}

function ratingForVerdict(data, displayedRating) {
  // A displayed anchored rating already matched the band used for scoring.
  if (starBandBounds(displayedRating)) return displayedRating;
  // Do not treat third-party relays, letter grades, or unreliable extractions
  // as the critic's own printed stars.
  const detected = detectBandFromReviewFile({ ...data, aggregatorStars: null });
  return detected && detected.highReliability && starBandBounds(detected.starsRaw) ? detected.starsRaw : null;
}
module.exports = { constrainStarVerdict, ratingForVerdict };
