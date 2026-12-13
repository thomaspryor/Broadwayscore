'use strict';

// 2026-12-13: the weekly newsletter draft shipped "Critics largely hail
// *Saigon* as..." because script readers of critic-consensus.json never
// stripped the generator's markdown. These pin the strip at the lib, at the
// shared reader, and at every writer/reader that has to call it.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { stripInlineMarkdown } = require('./strip-inline-markdown');
const { getShowConsensusText } = require('./critic-consensus-lookup');

test('strips italic, bold, code and links; leaves plain text alone', () => {
  assert.strictEqual(stripInlineMarkdown('Critics largely hail *Saigon* as a gorgeous epic'), 'Critics largely hail Saigon as a gorgeous epic');
  assert.strictEqual(stripInlineMarkdown('**HOLE!** wins'), 'HOLE! wins');
  assert.strictEqual(stripInlineMarkdown('a `b` [c](https://x.y)'), 'a b c');
  assert.strictEqual(stripInlineMarkdown('5 * 3 stars'), '5 * 3 stars');
  assert.strictEqual(stripInlineMarkdown(null), null);
  assert.strictEqual(stripInlineMarkdown(''), '');
});

test('shared consensus reader (opening-night broadcast) returns plain text', () => {
  const data = { shows: { 'saigon-off-broadway-2026': { text: 'Critics hail *Saigon* as hypnotic.' } } };
  assert.strictEqual(getShowConsensusText(data, 'saigon-off-broadway-2026'), 'Critics hail Saigon as hypnotic.');
  assert.strictEqual(getShowConsensusText(data, 'missing'), null);
});

test('writer and direct readers of critic-consensus.json call the strip', () => {
  const root = path.join(__dirname, '..', '..');
  const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
  assert.match(read('scripts/generate-critic-consensus.js'), /consensus = stripInlineMarkdown\(consensus\)/);
  assert.match(read('scripts/newsletter/generate.mjs'), /stripInlineMarkdown\(_consensus\[showId\]\.text\)/);
  assert.match(read('scripts/generate-mobile-show-details.js'), /t: stripInlineMarkdown\(consensus\.text\)/);
});
