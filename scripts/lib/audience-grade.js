// Audience letter grade for scripts (videos, social posts). Audience is always a GRADE, never a number.
// Mirrors getAudienceGrade() in src/lib/audience-grade-utils.ts (TS cannot be required from node scripts);
// scripts/lib/audience-grade.test.js fails if the thresholds, letters or colours drift apart.
// The full-confidence bar from src/config/audience-grade.json (shared with the site). Videos use the stricter bar, not the
// 10-review display minimum, so a grade built on a small sample never ships in a video without the site's small-sample note.
const MIN_AUDIENCE_REVIEWS = require('../../src/config/audience-grade.json').fullConfidenceReviews;
const BANDS = [
  [90, 'A+', '#22c55e', '#ffffff'], [88, 'A', '#22c55e', '#ffffff'], [83, 'A-', '#14b8a6', '#ffffff'],
  [78, 'B+', '#14b8a6', '#ffffff'], [73, 'B', '#d97706', '#1a1a1a'], [68, 'B-', '#d97706', '#1a1a1a'],
  [63, 'C+', '#ef4444', '#ffffff'], [58, 'C', '#ef4444', '#ffffff'], [53, 'C-', '#ef4444', '#ffffff'],
  [48, 'D', '#ef4444', '#ffffff'],
];
function getAudienceGrade(score) {
  if (score == null) return null;
  for (const [min, grade, color, textColor] of BANDS) if (score >= min) return { grade, color, textColor };
  return { grade: 'F', color: '#ef4444', textColor: '#ffffff' };
}
// slim data au.sources.<src>.c is the per-source review count
function totalAudienceReviews(au) {
  return Object.values((au && au.sources) || {}).reduce((n, s) => n + ((s && s.c) || 0), 0);
}
module.exports = { MIN_AUDIENCE_REVIEWS, BANDS, getAudienceGrade, totalAudienceReviews };
