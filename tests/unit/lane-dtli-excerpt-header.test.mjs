// galileo-2026 (2026-12-06): the lane's DTLI excerpt kept the review card's header (outlet, critic, date), and that
// header led the published pull quote ("New York Daily News Chris Jones December 6, 2026. But sexing up ...").
// Card markup below is DTLI's real shape (data/aggregator-archive/dtli/*.html, review-item).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { citedExcerpts } = require('../../scripts/lib/opening-night-lane/discovery.js');

const PAGE = 'https://didtheylikeit.com/shows/galileo/';
const QUOTE = 'But sexing up Galileo Galilei is not the problem here. On the contrary, both Esparza and Kushnier offer enjoyably theatrical performances.';
const card = (header) => `<section class="section-review-page"><div class="review-item">
  <div class="review-item-header">${header}
    <img src="https://didtheylikeit.com/wp-content/themes/didthey/images/BigThumbs_UP.png" alt="BigThumbs_UP" class="image-2">
    <h2 class="review-item-critic-name"><a href="/?s=Chris Jones&amp;searchfor=critics">Chris<br>Jones</a></h2>
  </div>
  <h3 class="review-item-date">December 6, 2026</h3>
  <p class="paragraph">${QUOTE}</p>
  <a href="https://www.nydailynews.com/2026/12/06/broadway-review-galileo/" class="button-pink review-item-button">READ THE REVIEW</a>
</div></section>`;

test('DTLI card with a text outlet header: the excerpt is the quote alone', () => {
  const out = citedExcerpts(card('<div class="review_image"><div>New York Daily News</div></div>'), PAGE);
  assert.deepEqual([...out.values()], [QUOTE]);
});

test('DTLI card with a logo outlet header: the excerpt is the quote alone', () => {
  const out = citedExcerpts(card('<img src="https://didtheylikeit.com/x/ny-times.png" alt="NEW YORK TIMES" class="review-item-attribution">'), PAGE);
  assert.deepEqual([...out.values()], [QUOTE]);
});

test('BWW <p> entry keeps its inline attribution (cleanExcerpt strips it downstream)', () => {
  const html = `<div class="article"><p>Helen Shaw, <a href="https://www.nytimes.com/2026/12/06/theater/galileo-review.html">The New York Times:</a> ${QUOTE}</p></div>`;
  const out = citedExcerpts(html, 'https://www.broadwayworld.com/article/Review-Roundup-GALILEO');
  assert.deepEqual([...out.values()], [`Helen Shaw, ${QUOTE}`]);
});

// Review prose that a non-DTLI card puts in a heading or a "*header*" class must survive the header strip, or the
// excerpt is silently truncated to whatever prose is left (second-opinion review of the fix above).
test('non-DTLI card: a long quote inside an <h3> is kept', () => {
  const html = `<div class="review-card"><h3>${QUOTE}</h3><a href="https://www.nydailynews.com/2026/12/06/broadway-review-galileo/">Read</a></div>`;
  assert.deepEqual([...citedExcerpts(html, PAGE).values()], [QUOTE]);
});

test('non-DTLI card: a "*header*" class wrapping <p> prose is kept', () => {
  const html = `<div class="review-card"><div class="review-header-quote"><p>${QUOTE}</p></div><a href="https://www.nydailynews.com/2026/12/06/broadway-review-galileo/">Read</a></div>`;
  assert.deepEqual([...citedExcerpts(html, PAGE).values()], [QUOTE]);
});
