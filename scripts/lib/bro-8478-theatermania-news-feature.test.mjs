import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { namedNonReviewReason } = require('./non-review-url-patterns.js');
const { isNamedNonReviewUrlRecord } = require('./review-guards.js');

const MCNEAL = 'https://www.theatermania.com/news/we-asked-chatgpt-to-review-robert-downey-jr-s-broadway-debut-in-the-ai-drama-mcneal_1751655/';
const INTERVIEW = 'https://www.theatermania.com/news/interview-danny-robins-on-how-222-a-ghost-story-escaped-dear-evan-hansens-theater-and-took-over-the-world_1855474/';
const REVIEWS = [
  'https://www.theatermania.com/news/review-222-a-ghost-story-a-boozy-dinner-party-becomes-a-late-night-vigil_1859012/',
  'https://www.theatermania.com/news/white-a-blank-page-or-canvas-or-is-it-art-proves-forever-fashionable-in-a-starry-broadway-revival_1803635/',
  'https://www.theatermania.com/news/off-broadway-review-table-17-presents-the-anatomy-of-a-breakup_1749210/',
  'https://www.theatermania.com/news/aladdin_67938/',
];

test('BRO-8478: TheaterMania interview and ChatGPT-parody features are not reviews', () => {
  assert.equal(namedNonReviewReason(MCNEAL), 'news-feature');
  assert.equal(namedNonReviewReason(INTERVIEW), 'news-feature');
});

test('BRO-8478: real TheaterMania /news/ reviews stay includable', () => {
  for (const u of REVIEWS) assert.equal(namedNonReviewReason(u), null, u);
});

test('BRO-8478: rebuild exclusion catches a Playbill-Verdict-sourced row pointing at the feature', () => {
  assert.equal(isNamedNonReviewUrlRecord({ url: MCNEAL, source: 'playbill-verdict' }), true);
  assert.equal(isNamedNonReviewUrlRecord({ url: REVIEWS[0], source: 'playbill-verdict' }), false);
});

test('BRO-8478: pre-2020 short ids (under 7 digits) are never caught by the prefix rule', () => {
  assert.equal(namedNonReviewReason('https://www.theatermania.com/news/interview-with-a-vampire_80029/'), null);
});

test('BRO-8478 cousin: NY Daily News dated Q&A interview is not a review, other NYDN reviews are', () => {
  const QA = 'https://www.nydailynews.com/2010/03/26/qa-hangover-star-justin-bartha-stars-in-stanley-tuccis-broadway-farce-lend-me-a-tenor/';
  assert.equal(namedNonReviewReason(QA), 'interview');
  assert.equal(isNamedNonReviewUrlRecord({ url: QA, source: 'dtli' }), true);
  assert.equal(namedNonReviewReason('https://www.nydailynews.com/2010/03/28/lend-me-a-tenor-review/'), null);
});
