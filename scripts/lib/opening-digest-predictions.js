'use strict';

function digestPrediction(important, excluded, predict) {
  return !important || excluded ? { expected: null, p25: null, p75: null, cohort: null, n: 0 } : predict();
}

const predictionExplanation = 'Needs-help checks apply to important shows: opened at least 2 days with less than 50% of expected reviews, or opened at least 3 days with fewer than 2 T1. Shows waiting on critics may appear in Other recent when no action is needed.';
module.exports = { digestPrediction, predictionExplanation };
