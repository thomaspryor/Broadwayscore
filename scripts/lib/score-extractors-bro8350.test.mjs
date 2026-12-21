// LIVE-DATA-LANE: known-show-titles.js reads data/shows.json directly (no fixture hook); the roundup case needs real titles to abstain.
// BRO-8350: class guard for "star-vs-score mismatch" cards. BRO-8320's two cases were fixed in
// data only, so the extractors kept misreading the same page shapes. Pinned here on the real shapes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { useShowsFixture } = require('./shows-json-fixture.js');
process.on('exit', useShowsFixture([]));
const { extractScore } = require('./score-extractors.js');

const PAD = 'The staging is busy and the cast gamely commits to the material on offer here. '.repeat(30);

test('spaced fraction "3 / 5 stars" is 3, never its denominator read as "5 stars" (Express / Hex)', () => {
  const text = `Hex review: Splashy spectacle, but it is all a bit of a jumble\n\n3 / 5 stars\n\nHex\n\n${PAD}`;
  const r = extractScore('', text, 'express-uk', 'Hex');
  assert.ok(r, 'a rating is read');
  assert.equal(r.originalScore, '3/5 stars');
});

test('own-line "2 / 5 stars" verdict mid-page is read; mid-prose "1/5 stars" is not (anchor kept)', () => {
  assert.equal(extractScore('', `${PAD}\n\n2 / 5 stars\n\n${PAD}${PAD}`, 'express-uk', 'Hex').originalScore, '2/5 stars');
  assert.equal(extractScore('', `${PAD}${PAD} we gave Cats 1/5 stars ${PAD}${PAD}`, 'express-uk', 'Hex'), null);
});
test('a verdict "4/5" is not displaced by a later attributed "2/5 stars" in the body', () => {
  const r = extractScore('', `Our verdict: 4/5\n\n${PAD}Other critics gave this 2/5 stars. ${PAD}`, 'express-uk', 'Hex');
  assert.equal(r.normalizedScore, 80);
});
test('a stray decorative glyph does not make a single Times review abstain', () => {
  const r = extractScore('', `Rated ★ by nobody.\nA fine night out. ★★★★☆ Runs to March. ${PAD}`, 'sunday-times', 'Hamilton');
  assert.equal(r && r.normalizedScore, 80);
});
test('letter grade: an explicit "Grade: A Title..." label still reads A', () => {
  assert.equal(extractScore('', 'Grade: A Raisin In The Sun is excellent and long enough text', 'huffpost', 'x').originalScore, 'A');
});

test('roundup: the show with a lone ☆ must not take the next item\'s ★★★★ (Sunday Times / Tortured Each Other)', () => {
  const text = `When We Have Sufficiently Tortured Each Other Dorfman, National Theatre, London SE1 ☆\n\nCate Blanchett live on stage and it is still really tedious. ${PAD}\n\nLeave to Remain Lyric Hammersmith, London W6 ★★★★\n\nWith Hamilton, Lin-Manuel Miranda ${PAD}`;
  const r = extractScore('', text, 'sunday-times', 'When We Have Sufficiently Tortured Each Other');
  assert.equal(r, null, 'abstain rather than read the neighbouring item');
});

test('Sunday Times single review is unchanged', () => {
  const r = extractScore('', `A fine night out. ★★★★☆ Runs to March. ${PAD}`, 'sunday-times', 'Hamilton');
  assert.equal(r && r.normalizedScore, 80);
});

test('letter grade: the article "A" opening a title in a ratings list is not grade A (HuffPost / Misery)', () => {
  const list = 'MISERY * out of **** Da no rating A Month In The Country ** 1/2 and more list text follows here';
  assert.equal(extractScore('', list, 'huffpost', 'Misery'), null);
});
test('letter grade: a real "Grade: A" verdict is still read', () => {
  assert.equal(extractScore('', 'Grade: A\n\nGreat show here and more text', 'huffpost', 'x').originalScore, 'A');
  assert.equal(extractScore('', 'rating: A- Terrific night out', 'huffpost', 'x').originalScore, 'A-');
});
