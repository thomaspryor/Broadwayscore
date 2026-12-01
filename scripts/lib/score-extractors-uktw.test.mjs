// BRO-8633: UK Theatre Web stars live in <span class='stars' title='N stars'>, not the body text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { extractScore } = require('./score-extractors.js');

const page = (title, n, sidebar = '') =>
  `<div class="long"><h1>${title}</h1><span class='stars' title='${n} stars'>${n}</span><br/>Seen at X${sidebar}</div>`;

test('uktw: 5-star review scores 100, 4-star scores 80 (not an LLM guess)', () => {
  assert.equal(extractScore(page('The Silence and the Noise', 5), 'body', 'uktw', 'The Silence and the Noise').normalizedScore, 100);
  assert.equal(extractScore(page('What The Animals Say', 4), 'body', 'uktw', 'What The Animals Say').normalizedScore, 80);
});

test('uktw: sidebar stars of other reviews are ignored', () => {
  const html = page('Show A', 3, "<span class='stars' title='5 stars'>5</span>");
  assert.equal(extractScore(html, 'x', 'uktw', 'Show A').normalizedScore, 60);
});

test('uktw: multiple review blocks pick the matching title, unmatched abstains', () => {
  const html = page('Show A', 2) + page('Show B', 5);
  assert.equal(extractScore(html, 'x', 'uktw', 'Show B').normalizedScore, 100);
  assert.equal(extractScore(html, 'x', 'uktw', 'Show C'), null);
});

test('uktw: no stars span returns null, never a generic guess', () => {
  assert.equal(extractScore('<h1>Show A</h1>', 'a ★★★★★ b', 'uktw', 'Show A'), null);
});

test('uktw: empty input is null, so no-score-outlet probes do not classify uktw as ratingless', () => {
  const { extractUKTWScore } = require('./score-extractors.js');
  assert.equal(extractUKTWScore('', ''), null);
});

test('uktw: single block whose h1 names another show does not lend its stars', () => {
  assert.equal(extractScore(page('Other Show', 5), 'x', 'uktw', 'Show A'), null);
});

test('uktw: earlier site-header h1, br before span, reordered attrs, entities in title', () => {
  const html = `<h1>UK Theatre Web</h1><div>x</div><h1>A Doll&#39;s House</h1><br/><span title='4 stars' class='stars'>4</span>`;
  assert.equal(extractScore(html, 'x', 'uktw', "A Doll's House").normalizedScore, 80);
});

test('uktw: same-titled blocks with conflicting stars abstain', () => {
  assert.equal(extractScore(page('Show A', 2) + page('Show A', 5), 'x', 'uktw', 'Show A'), null);
});

test('uktw: registry alias resolves to the extractor', () => {
  const { OUTLET_EXTRACTORS } = require('./score-extractors.js');
  assert.equal(typeof OUTLET_EXTRACTORS.uktw, 'function');
});

test('uktw: real page markup (prose removed, sidebar of other reviews kept) reads 5/5 by both routes', async () => {
  const fs = await import('node:fs');
  const html = fs.readFileSync(new URL('../fixtures/uktw-review-page.html', import.meta.url), 'utf8');
  assert.equal(extractScore(html, '', 'uktw', 'The Silence and the Noise').originalScore, '5/5 stars');
  assert.equal(extractScore(html, '', 'some-new-outlet', 'The Silence and the Noise').originalScore, '5/5 stars');
});
