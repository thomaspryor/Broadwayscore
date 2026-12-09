// BRO-8985: the WordPress/Jetpack rating block ("⭐ ⭐ ⭐ ⭐ Rating: 3.5 out of 5.")
// draws its half star as an image, so counting the emoji read every half-star
// rating as the next whole star. Ten stored reviews carried the inflated value
// (Lilithia's Elf: 3.5 stored as 4/5, published 80) and kept the daily
// "Quality: star-vs-score mismatch" row red for 17 days.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { extractLeadEmojiStars, extractGenericStarRating } = require('./score-extractors.js');

test('the printed "Rating: N out of 5" label beats the emoji count', () => {
  const elf = 'by Stephanie Chin Posted on December 2, 2026 Elf The Musical – Theatre Review ⭐ ⭐ ⭐ ⭐ Rating: 3.5 out of 5. Very loosely based on the 2003 film';
  assert.deepEqual(extractLeadEmojiStars(elf), { originalScore: '3.5/5 stars', normalizedScore: 70, source: 'unicode-stars' });
  assert.deepEqual(extractGenericStarRating(elf, elf), { originalScore: '3.5/5 stars', normalizedScore: 70, source: 'unicode-stars' });
  // 4.5 rendered as five emoji
  assert.equal(extractLeadEmojiStars('Review ⭐ ⭐ ⭐ ⭐ ⭐ Rating: 4.5 out of 5. A show').normalizedScore, 90);
});

test('the label is read even when it falls just past the 300-char lead window', () => {
  const t = `REVIEW: Scots ${'word '.repeat(52)}★★★★½ , Review ⭐ ⭐ ⭐ ⭐ ⭐ Rating: 4.5 out of 5. A show`;
  assert.ok(t.indexOf('⭐') < 300 && t.indexOf('Rating:') > 290, 'fixture straddles the lead window');
  assert.equal(extractLeadEmojiStars(t).originalScore, '4.5/5 stars');
});

test('whole-star blocks and unlabelled runs keep their old reading', () => {
  assert.equal(extractLeadEmojiStars('Review ⭐ ⭐ ⭐ ⭐ Rating: 4 out of 5. Good').originalScore, '4/5 stars');
  assert.equal(extractLeadEmojiStars('Review ⭐ ⭐ ⭐ Rating: 3 out of 5.0 stars').originalScore, '3/5 stars');
  assert.equal(extractLeadEmojiStars('Headline ⭐⭐⭐⭐ What is it about?').originalScore, '4/5 stars');
  // an out-of-range label is not a rating
  assert.equal(extractLeadEmojiStars('Review ⭐ ⭐ ⭐ Rating: 0 out of 5').originalScore, '3/5 stars');
});

test('a label that disagrees with the stars, or is malformed, never overrides them', () => {
  // quoted rating of something else: stars win (old behaviour), not the label
  assert.equal(extractLeadEmojiStars('Review ⭐ ⭐ ⭐ ⭐ Rating: 2 out of 5. A show').originalScore, '4/5 stars');
  // denominator 5.5 and non-half values are not Jetpack labels
  assert.equal(extractLeadEmojiStars('Review ⭐ ⭐ ⭐ ⭐ Rating: 3.5 out of 5.5').originalScore, '4/5 stars');
  assert.equal(extractLeadEmojiStars('Review ⭐ ⭐ ⭐ ⭐ Rating: 3.7 out of 5').originalScore, '4/5 stars');
  // six stars is still rejected, label or not
  assert.equal(extractLeadEmojiStars('Review ⭐ ⭐ ⭐ ⭐ ⭐ ⭐ Rating: 3.5 out of 5'), null);
});
