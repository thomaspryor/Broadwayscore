'use strict';

// 2026-12-13: the weekly newsletter draft shipped "Critics largely hail
// *Saigon* as..." because script readers of critic-consensus.json never
// stripped the generator's markdown. These pin the strip at the lib, at the
// shared reader, and at every writer/reader that has to call it.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { stripInlineMarkdown, replaceEmDashes, toPlainProse } = require('./strip-inline-markdown');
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
  assert.match(read('scripts/generate-critic-consensus.js'), /consensus = toPlainProse\(consensus\)/);
  assert.match(read('scripts/newsletter/generate.mjs'), /toPlainProse\(_consensus\[showId\]\.text\)/);
  assert.match(read('scripts/generate-mobile-show-details.js'), /t: toPlainProse\(consensus\.text\)/);
  assert.match(read('scripts/lib/critic-consensus-lookup.js'), /toPlainProse\(showConsensus\.text/);
  assert.match(read('scripts/generate-guide-editorials.js'), /toPlainProse\(await generateEditorial/);
  assert.match(read('scripts/generate-mobile-data.js'), /entry\.syn = toPlainProse\(show\.synopsis\)/);
});

// Tom's no-em-dash rule for reader-facing text (Dec 14 2026): the generators
// are told not to write them, and every reader cleans what is already stored.
const EM_DASH_CASES = [
  ['A warm show \u2014 if a slight one.', 'A warm show, if a slight one.'],
  ['Funny\u2014and moving.', 'Funny, and moving.'],
  ['Songs, \u2014 dances', 'Songs, dances'],
  ['Runs 2\u20143 hours', 'Runs 2-3 hours'],
  ['A triumph \u2014.', 'A triumph.'],
  ['Bold \u2014 brash \u2014 loud', 'Bold, brash, loud'],
  ['\u2014 Opening line', 'Opening line'],
  ['Ends with a dash \u2014', 'Ends with a dash'],
  ['No dash here.', 'No dash here.'],
];

test('replaceEmDashes turns em dashes into plain punctuation', () => {
  for (const [input, want] of EM_DASH_CASES) assert.strictEqual(replaceEmDashes(input), want, input);
  assert.strictEqual(replaceEmDashes(null), null);
  assert.strictEqual(replaceEmDashes(''), '');
});

test('toPlainProse strips markdown and em dashes together', () => {
  assert.strictEqual(toPlainProse('*Maybe Happy Ending* \u2014 a tender robot romance'), 'Maybe Happy Ending, a tender robot romance');
});

test('the site copy of the rules matches this one (same cases in formatting.ts test)', () => {
  const ts = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'lib', 'formatting.ts'), 'utf8');
  const js = fs.readFileSync(__filename.replace('.test.js', '.js'), 'utf8');
  const rules = (src) => (src.match(/function replaceEmDashes[\s\S]*?\n\}/) || [''])[0].match(/\.replace\(\/[^\n]*/g);
  assert.deepStrictEqual(rules(ts).map((r) => r.replace(/ as T;$/, '').replace(/;$/, '')), rules(js).map((r) => r.replace(/;$/, '')));
});

test('generator prompts forbid em dashes', () => {
  const root = path.join(__dirname, '..', '..');
  for (const p of ['scripts/generate-critic-consensus.js', 'scripts/generate-guide-editorials.js']) {
    assert.match(fs.readFileSync(path.join(root, p), 'utf8'), /Never use em dashes/, p);
  }
});

test('stored consensus texts come out of the shared reader with no em dash', (t) => {
  const file = path.join(__dirname, '..', '..', 'data', 'critic-consensus.json');
  if (!fs.existsSync(file)) return t.skip('critic-consensus.json not present');
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  const bad = Object.keys(data.shows || {}).filter((id) => /\u2014/.test(getShowConsensusText(data, id) || ''));
  assert.deepStrictEqual(bad, []);
});
