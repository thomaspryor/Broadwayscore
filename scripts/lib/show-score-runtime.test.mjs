// BRO-9258: Show Score runtime extraction. Rope (off-Broadway 2026, ~95 min)
// was stored as "5h" because the old loose regex read a review card
// ("Dec 5" + review text starting with "H") as a runtime.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { JSDOM } = require('jsdom');
const { parseShowScoreDuration, extractShowScoreRuntime } = require('./show-score-runtime.js');

const doc = (html) => new JSDOM(`<!doctype html><body>${html}</body>`).window.document;

const REVIEW_CARDS = `
  <div class="show-v3-show-page">
    <div class="reviews-module__review"><span class="reviews-module__review-date">Dec 5</span>


      <p>Haunting and tense, a great night</p></div>
    <div class="reviews-module__review"><span class="reviews-module__review-date">Dec 2</span>
      <p>Hilarious cast</p></div>
  </div>`;

test('a review dated the 5th whose text starts with H is not a runtime (Rope)', () => {
  assert.equal(extractShowScoreRuntime(doc(`<div class="show-v3-hero__meta"><span>Open run</span></div>${REVIEW_CARDS}`)), null);
});

test('reads the At a glance Running time fact', () => {
  const d = doc(`<div class="show-v3-glance__fact">Running time
    2 hrs 45 mins</div>${REVIEW_CARDS}`);
  assert.equal(extractShowScoreRuntime(d), '2h 45m');
});

test('reads the hero meta span, including a 0h show (Stick Man)', () => {
  const d = doc(`<div class="show-v3-hero__meta"><span>Closed</span><span>0h 55m</span><span>London: Soho</span></div>${REVIEW_CARDS}`);
  assert.equal(extractShowScoreRuntime(d), '55m');
});

test('only whole-text durations parse', () => {
  assert.equal(parseShowScoreDuration('2h 45m'), '2h 45m');
  assert.equal(parseShowScoreDuration('90 mins'), '1h 30m');
  assert.equal(parseShowScoreDuration('2h'), '2h');
  assert.equal(parseShowScoreDuration('Dec 5\n\n\nHaunting'), null);
  assert.equal(parseShowScoreDuration('5 hours ago'), null);
  assert.equal(parseShowScoreDuration('12h'), null); // > 6h cap
  assert.equal(parseShowScoreDuration(''), null);
});

test('a labelled Running time with a trailing note still parses', () => {
  assert.equal(extractShowScoreRuntime(doc('<div class="show-v3-glance__fact">Running time 2 hrs 45 mins, including one intermission</div>')), '2h 45m');
  assert.equal(extractShowScoreRuntime(doc('<div class="show-v3-glance__fact">Running time 2 hours, 15 minutes</div>')), '2h 15m');
});

test('an incomplete labelled duration does not publish its hour prefix', () => {
  assert.equal(extractShowScoreRuntime(doc('<div class="show-v3-glance__fact">Running time 2h 45</div>')), null);
});
