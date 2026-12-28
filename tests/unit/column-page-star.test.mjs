/**
 * BRO-10032: a column reviewing several shows must give each show its own star, or none.
 * The backfill had stored the first show's star on four reviews of a later show (Ruthless! got Beginners' 5/5).
 *
 * Run: node --test tests/unit/column-page-star.test.mjs
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { recoverScoreFromHtml } = require('../../scripts/lib/ingest-html-score.js');

const page = (title, desc, body = '') => `<html><head><title>${title}</title><meta name="description" content="${desc}"></head><body><h1>${title}</h1>${body}</body></html>`;
const star = (html, outlet, show, text = '') => (recoverScoreFromHtml(html, text, outlet, show) || {}).originalScore;

describe('Times / Sunday Times column whose stars are only in the page description', () => {
  const column = page('Theatre review: Paper Moons; Harbour Lights; Quiet Harvest', 'Paper MoonsOld Mill, London SE1 ★★★★★The Mill has a fine evening');
  test("a later show never takes the first show's star", () => {
    assert.equal(star(column, 'sunday-times', 'Quiet Harvest'), undefined);
    assert.equal(star(column, 'times-uk', 'Harbour Lights'), undefined);
  });
  test('the first show keeps its own star', () => {
    assert.equal(star(column, 'sunday-times', 'Paper Moons'), '5/5 stars');
  });
  test('two groups in the description: each show gets its own, glued words and entities included', () => {
    const two = page('Theatre review: Paper Moons, Old Mill; Salt &#038; the Harvest, New Mill',
      'THIS WEEK’S THEATREPaper MoonsOld Mill, London SW1 ★★★Salt &#038; the HarvestNew Mill, London W1 ★★★★Arts');
    assert.equal(star(two, 'sunday-times', 'Paper Moons'), '3/5 stars');
    assert.equal(star(two, 'sunday-times', 'Salt & the Harvest'), '4/5 stars');
  });
  test('an entity in a single-show headline is not a second show', () => {
    assert.equal(star(page('Theatre review: Salt &amp; Smoke at the Old Mill', '★★☆☆☆A long night'), 'times-uk', 'Salt & Smoke'), '2/5 stars');
  });
});

describe('Times column: gaps the reviewers found', () => {
  const title = 'Theatre review: Paper Moons; The King&#x27;s Garden; 1984';
  test("a stored excerpt carrying the first show's star is not taken for a later show", () => {
    const excerpt = `Paper Moons Old Mill, London SE1 ★★★★★ ${'A fine evening at the mill. '.repeat(8)}`;
    assert.equal(star(page(title, 'x'), 'times-uk', '1984', excerpt), undefined);
    assert.equal(star(page('Paper Moons; 1984', 'x'), 'times-uk', '1984', `Paper Moons; 1984 ${excerpt}`), undefined);
    assert.equal(star(page(title, 'x'), 'times-uk', 'Paper Moons', excerpt), '5/5 stars');
  });
  test('apostrophe entities, glued digits and reordered meta attributes still match', () => {
    const html = `<html><head><title>${title}</title><meta data-rh="true" content="The King&#x27;s GardenOld Mill ★★★★ Good 1984Playhouse ★★" name="description"></head></html>`;
    assert.equal(star(html, 'times-uk', "The King's Garden"), '4/5 stars');
    assert.equal(star(html, 'times-uk', '1984'), '2/5 stars');
  });
});

describe('Financial Times column', () => {
  const pad = 'The staging is careful and the cast commit to every scene. '.repeat(6);
  const head = 'Best new theatre: Paper Moons, Harbour Lights on x (opens in a new window) ';
  const text = `${head.repeat(6)}Paper Moons Old Mill, London ${pad} ★★★★☆ To May 1, oldmill.example As ever, tides matter in Harbour Lights. ${pad} ★★★☆☆ To May 9`;
  const html = page('Best new theatre: Paper Moons, Harbour Lights', 'A round-up', `<p>${text}</p>`);
  test('headline and share-link mentions do not count for the first review', () => {
    assert.equal(star(html, 'financialtimes', 'Harbour Lights', text), '3/5 stars');
    assert.equal(star(html, 'financialtimes', 'Paper Moons', text), '4/5 stars');
  });
  test('a link inside the first review does not hide the review from its own show', () => {
    const linked = text.replace(' ★★★★☆', ' Paper Moons trailer (opens in a new window). ★★★★☆').replace('tides matter', 'unlike Paper Moons, tides matter');
    assert.equal(star(page('x', 'y', `<p>${linked.replace('Old Mill, London', `Paper Moons shines. ${pad}`)}</p>`), 'financialtimes', 'Paper Moons'), '4/5 stars');
  });
  test("a stored excerpt without stars does not turn the page into a single review", () => {
    assert.equal(star(html, 'financialtimes', 'Harbour Lights', 'A short excerpt.'), '3/5 stars');
    assert.equal(star(html, 'financialtimes', 'Unrelated Show', 'A short excerpt.'), undefined);
  });
});
