// BRO-8875: pull quotes led by byline/dateline header text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { stripBylineDatelineHeader, hasBylineDatelineHeader, llmQuoteHardRejectReason } = require('./pull-quote-guards.js');
const { cleanExcerpt } = require('./rebuild-helpers.js');
const { isRoundupPageAsReview } = require('./review-guards.js');

// Header shapes from the 2026-12-06 opening-night watch (real reviews.json rows).
const HEADERS = [
  ['May 6, 2024: Bawdy and bold, this revival delivers.', 'Bawdy and bold, this revival delivers.'],
  ['End of the Rainbow By Thom Geier April 4, 2012 4:00 a.m. ET Add Us On You have to hit the road.', 'You have to hit the road.'],
  ['Theater Review Date: March 26, 2023. Author: Jane Q. Smith. A thrilling night at the theater.', 'A thrilling night at the theater.'],
  ['Magnolia Ballet mixes many genres By Karen Topham May 21, 2022 A rich, strange evening.', 'A rich, strange evening.'],
];

test('byline/dateline header is stripped from the front of a quote', () => {
  for (const [input, expected] of HEADERS) {
    assert.equal(stripBylineDatelineHeader(input), expected, input);
    assert.equal(hasBylineDatelineHeader(input), true, input);
  }
});

test('a date inside the sentence or at the end is never touched', () => {
  for (const q of [
    'It opened on May 6, 2024: and was great.',
    'A fine show, By Jane Doe, May 6, 2024.',
    'The 2024 revival is a triumph.',
    'May 6, 2024: ',
  ]) assert.equal(stripBylineDatelineHeader(q), q, q);
});

test('write-time hard guard and cleanExcerpt both catch the header', () => {
  assert.equal(llmQuoteHardRejectReason(HEADERS[0][0], null), 'byline-dateline-header');
  assert.equal(llmQuoteHardRejectReason('A clean, confident sentence about the show.', null), null);
  assert.ok(!/^May 6/.test(cleanExcerpt(HEADERS[0][0]) || ''));
});

test('LA Drama Critics Circle and SoundCloud pages are roundups, other outlets are not', () => {
  assert.equal(isRoundupPageAsReview({ url: 'https://ladramacriticscircle.com/radio-galaxy/', outletId: 'la-drama-critics-circle' }), true);
  assert.equal(isRoundupPageAsReview({ url: 'https://soundcloud.com/latheatrebites/funny-girl', outletId: 'soundcloud' }), true);
  assert.equal(isRoundupPageAsReview({ url: 'https://www.nytimes.com/2024/05/06/theater/x.html', outletId: 'nytimes' }), false);
});

test('an Author name never swallows the first word of the real text', () => {
  assert.equal(stripBylineDatelineHeader('Long Title Date: May 5, 2020 Author: Bob Smith. Real text follows here.'), 'Real text follows here.');
  assert.equal(stripBylineDatelineHeader('Review Date: March 26, 2023. Author: Jane Q. Smith. A thrilling night.'), 'A thrilling night.');
});

test('an Author name with no closing period is left alone rather than guessing where prose starts', () => {
  assert.equal(stripBylineDatelineHeader('Review Date: May 5, 2020 Author: Bob Smith Brilliant performances follow.'), 'Author: Bob Smith Brilliant performances follow.');
});
