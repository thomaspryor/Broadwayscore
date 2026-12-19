'use strict';

/**
 * Text rules for the Critics' Take paragraph (BRO-9472).
 *
 * The take is prose for readers. It must never quote raw review scores: the
 * site already shows the Critic Score badge, and a model reading "74/100"
 * once called two positive reviews proof the show "falls short" (That Tap
 * Dance Show, Dec 2026). The prompt now gives each review a verdict word
 * instead of a number, tells the model not to use numbers, and
 * mentionsRawScore() catches any take that quotes one anyway, both fresh
 * replies and takes already stored.
 */

/** Prompt line shared by every Critics' Take prompt. */
const NO_SCORE_NUMBERS_RULE =
  '- Never mention scores, ratings, stars, grades, averages or any number out of 100; describe the reception in words';

// Narrow on purpose: "4 out of 5 critics", "scored 12 Tony nominations" and
// "averaging 150 minutes" are ordinary prose and must not match.
const RAW_SCORE_PATTERNS = [
  /\b\d{1,3}(?:\s*[-–]\s*\d{1,3})?\s*\/\s*100\b/, // 74/100, 78-84/100
  /\b\d{1,3}\s+out\s+of\s+100\b/i,
  /\b(?:avg\.?|averag(?:e|es|ed|ing))\s+(?:of\s+|about\s+|around\s+|roughly\s+|near\s+)?\d{2,3}\b(?!\s*(?:minutes?|mins?|hours?|performances?|shows?|%|percent))/i,
  /\b(?:scores?|scored|scoring|rates?|rated|rating)\s+(?:it|them)\s+(?:an?\s+|at\s+)?\d{1,3}\b/i, // score it 74, rate it 4
  /\b\d(?:\.5)?[- ]?stars?\b(?!\s+of\b)/i, // 4 stars, 4.5-star
  /\bscores?\s+of\s+\d{1,3}\s*[-–]\s*\d{1,3}\b/i, // scores of 90-95
];

/** True when a take quotes a numeric score ("74/100", "avg 73", "score it 74", "4 stars"). */
function mentionsRawScore(text) {
  const s = String(text || '');
  return RAW_SCORE_PATTERNS.some(re => re.test(s));
}

module.exports = { NO_SCORE_NUMBERS_RULE, mentionsRawScore };
