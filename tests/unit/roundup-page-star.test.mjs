/**
 * BRO-10032: an Express / Scotsman / i page reviewing several shows must give each show its own star, or none.
 * Killer Joe carried Translations' 5/5, Armour carried A Chorus Line's 5/5.
 *
 * Run: node --test tests/unit/roundup-page-star.test.mjs
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { recoverScoreFromHtml } = require('../../scripts/lib/ingest-html-score.js');
const { extractScore } = require('../../scripts/lib/score-extractors.js');

const { extractExplicitScore } = require('../../scripts/lib/llm-score-extractor.js');

const star = (html, outlet, show) => (recoverScoreFromHtml(html, '', outlet, show) || {}).originalScore;
const express = (headline, rated, n, body) => `<html><head><title>${headline} | Theatre | Entertainment | Express.co.uk</title>
<script type="application/ld+json">{"itemReviewed":{"@type":"Product","name":"${rated}","review":{"reviewRating":{"ratingValue":${n}}}}}</script></head>
<body><h1>${headline}</h1><div class="ratingcontainer">${n} / 5 stars</div>${body}</body></html>`;

describe('Express page reviewing several shows', () => {
  const html = express('Theatre reviews: Paper Moons and Harbour Lights', 'Paper Moons', 5,
    '<h2>Paper Moons</h2><p>A fine evening.</p><p>HARBOUR LIGHTS</p><p>Rating: 2/5 - Old Mill, until May</p><p>A long night.</p>');
  test('the later show gets its own rating, the first keeps the page rating', () => {
    assert.equal(star(html, 'express-uk', 'Harbour Lights'), '2/5 stars');
    assert.equal(star(html, 'express-uk', 'Paper Moons'), '5/5 stars');
  });
  test("a closing verdict that names no show is not guessed", () => {
    const v = express('Theatre reviews: Paper Moons and Harbour Lights', 'Paper Moons', 5,
      '<h2>Paper Moons</h2><p>A fine evening.</p><p>Then the port.</p><p>VERDICT: 3/5</p>');
    assert.equal(star(v, 'express-uk', 'Harbour Lights'), undefined);
  });
  test("page data naming another show marks the page as several, whatever the headline says", () => {
    const h = express('Hobbits on stage: The Old Mill and Harbour Lights', 'Harbour Lights', 2, '<h2>Harbour Lights</h2><p>Only one rings true.</p>');
    assert.equal(star(h, 'express-uk', 'The Old Mill'), undefined);
    assert.equal(star(h, 'express-uk', 'Harbour Lights'), '2/5 stars');
  });
  test('a list of ratings under a singular headline gives each show its own', () => {
    const h = `<html><head><title>Theatre review: Paper Moons, Harbour Lights | Theatre | Entertainment | Express.co.uk</title></head><body>
      <h3>Paper Moons</h3><b>5/5</b><p>Old Mill, London. Grand.</p><h3>Harbour Lights</h3><b>4/5</b><p>New Mill.</p></body></html>`;
    assert.equal(star(h, 'express-uk', 'Harbour Lights'), '4/5 stars');
  });
  test('a single review still reads the page rating, also when the names differ', () => {
    assert.equal(star(express('Harbour Lights review: a triumph', 'Harbour Lights: The Musical', 4, '<p>Good.</p>'), 'express-uk', 'Harbour Lights'), '4/5 stars');
    assert.equal(star(express('A night at the port', 'Port', 4, '<p>Good.</p>'), 'express-uk', 'Harbour Lights'), '4/5 stars');
  });
  test('the collector path (page data first, then a model) follows the same rule', async () => {
    const got = await extractExplicitScore({ html, text: '', outletId: 'express-uk', showTitle: 'Harbour Lights' });
    assert.equal(got.originalScore, '2/5 stars');
    const none = express('Theatre reviews: Paper Moons and Harbour Lights', 'Paper Moons', 5, '<p>Then the port. VERDICT: 3/5</p>');
    assert.equal(await extractExplicitScore({ html: none, text: '', outletId: 'sunday-express', showTitle: 'Harbour Lights' }), null);
  });
  test('gaps the reviewers found: dates, longer titles, one-show "reviews", fractions in a single review', () => {
    const date = express('Theatre reviews: Paper Moons and Harbour Lights', 'Paper Moons', 5, '<h2>Paper Moons</h2><p>Grand.</p><h2>Harbour Lights</h2><p>Until 2/5/2024.</p>');
    assert.equal(star(date, 'express-uk', 'Harbour Lights'), undefined);
    const longer = express('Theatre reviews: Moonstruck and Moon', 'Moonstruck', 5, '<h2>Moonstruck</h2><p>Grand.</p><p>MOON</p><p>Rating: 2/5</p>');
    assert.equal(star(longer, 'express-uk', 'Moon'), '2/5 stars');
    const pair = express('Theatre reviews: Moons and Tides, Moons', 'Moons and Tides', 5, '<h2>Moons and Tides</h2><p>Grand.</p><p>MOONS Rating: 2/5</p>');
    assert.equal(star(pair, 'express-uk', 'Moons'), undefined);
    const one = `<title>Theatre reviews: Salt and Smoke | Theatre | Entertainment | Express.co.uk</title><script type="application/ld+json">{"ratingValue":4}</script><p>Good.</p>`;
    assert.equal(star(one, 'express-uk', 'Salt and Smoke'), '4/5 stars');
    const single = express('Harbour Lights review: a triumph, at last', 'Harbour Lights', 4, '<p>By A Critic. Harbour Lights drew 2/5 from some, yet it shines.</p>');
    assert.equal(star(single, 'express-uk', 'Harbour Lights'), '4/5 stars');
  });
  test('stored text alone: the first rating is not taken for the later show', () => {
    const text = 'Theatre reviews: Paper Moons and Harbour Lights\n5 / 5 stars\nPaper Moons is grand.\nHARBOUR LIGHTS\nRating: 2/5\nLong.';
    assert.equal(extractScore('', text, 'express-uk', 'Harbour Lights').originalScore, '2/5 stars');
  });
});

describe('Scotsman and i columns with a star row per show', () => {
  const rows = '<p>Paper Moons, Old Mill, Glasgow ★★★★★</p><p>Grand.</p><p>Harbour Lights, New Mill, Glasgow ★★</p><p>Long.</p>';
  test('each show gets the row that names it', () => {
    const sc = `<title>Theatre reviews: Paper Moons | Harbour Lights</title><h1>Theatre reviews: Paper Moons | Harbour Lights</h1>${rows}`;
    assert.equal(star(sc, 'the-scotsman', 'Harbour Lights'), '2/5 stars');
    assert.equal(star(sc, 'the-scotsman', 'Paper Moons'), '5/5 stars');
    const i = `<title>Paper Moons and Harbour Lights: The best of the week’s live reviews</title>${rows}`;
    assert.equal(star(i, 'i-paper', 'Harbour Lights'), '2/5 stars');
  });
  test("a comparison in another show's closing sentence is not a label", () => {
    const c = `<title>Theatre reviews: Paper Moons and Harbour Lights</title><p>Paper Moons, unlike Harbour Lights, is a triumph. ★★★★★</p><p>Harbour Lights is unrated.</p>`;
    assert.equal(star(c, 'the-scotsman', 'Harbour Lights'), undefined);
  });
  test('two rows with the same name, or no row for the show, give nothing', () => {
    const two = `<title>Theatre reviews: Aladdin | Aladdin</title><p>Aladdin, Old Mill ★★★★</p><p>x</p><p>Aladdin, New Mill ★★★</p>`;
    assert.equal(star(two, 'the-scotsman', 'Aladdin'), undefined);
    assert.equal(extractScore('', 'Aladdin, Old Mill ★★★★\nGrand.\nAladdin, New Mill ★★★\nLong.', 'the-scotsman', 'Aladdin'), null);
    assert.equal(star(`<title>Theatre reviews: Paper Moons | Harbour Lights</title>${rows}`, 'the-scotsman', 'Quiet Harvest'), undefined);
  });
});
