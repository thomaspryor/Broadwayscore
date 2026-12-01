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
