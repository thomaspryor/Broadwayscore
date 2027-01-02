// BRO-10468: La Voce prints "***/***** (three stars out of five)"; the star stored must be this show's. All text here is made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { useShowsFixture } = require('./shows-json-fixture.js');
process.on('exit', useShowsFixture([{ id: 'cake-heist-off-broadway-2026', title: 'Cake Heist!', category: 'off-broadway', status: 'open' }]));
const { asteriskStarLine } = require('./asterisk-star-lines.js');
const { extractScore } = require('./score-extractors.js');
const { findRunLineHeadings } = require('./run-line-headings.js');
const star = (t, title) => asteriskStarLine(t, title)?.originalScore;
const fill = 'The evening moves quickly and the cast finds a fresh joke in each scene. '.repeat(8);

test('every printed form of one rating is read', () => {
  for (const [line, want] of [
    ['***/***** (three stars out of five)', '3/5 stars'], ['**½ / ***** (two and a half stars out of five)', '2.5/5 stars'],
    ['** ½ /***** (two and a half stars out of five)', '2.5/5 stars'], ['***½ / ***** (3.5 stars out of 5)', '3.5/5 stars'],
    ['*****/***** (five out of five stars)', '5/5 stars'], ['**/ (two stars out of five)', '2/5 stars'],
    ['/ (three and a half stars out of five)', '3.5/5 stars'], ['★★★½☆', '3.5/5 stars'],
  ]) assert.equal(star(`Cake Heist! Through May 3 at Dockside Playhouse (15 Pier).\n\n${line}\n\n${fill}`, 'Cake Heist!'), want, line);
});

test('in a column on several shows each show gets its own rating, and a show the column does not bill gets none', () => {
  const t = `Cake Heist! Through May 3 at Dockside Playhouse (15 Pier).\n\n**** / ***** (four out of five stars)\n\n${fill} Fans of The Polite Mole will smile.\n\n${fill}The Polite Mole Through May 9 at Annex Theater (9 Side).\n\n** / ***** (two stars out of five)\n\n${fill}`;
  assert.equal(star(t, 'Cake Heist!'), '4/5 stars');
  assert.equal(star(t, 'The Polite Mole'), '2/5 stars');
  assert.equal(asteriskStarLine(t, 'The Glass Orchard'), null);
  assert.equal(extractScore('', t, 'la-voce-di-new-york', 'The Polite Mole').originalScore, '2/5 stars');
  assert.equal(extractScore('', t, 'la-voce-di-new-york', 'The Glass Orchard'), null, 'the first rating on the page is not taken instead');
});

test('no such line: other readers go on', () => {
  assert.equal(asteriskStarLine(`${fill} (starring two big names)`, 'Cake Heist!'), undefined);
});

test('a billing line with no address is a heading only when a star line follows', () => {
  const t = `Cake Heist! . Through May 3 at Dockside Playhouse\n\n/ (four stars out of five)\n\n${fill}\n\nThe Polite Mole . Through May 9 at the Annex Theater\n\n**/ (two stars out of five)\n\n${fill}`;
  assert.deepEqual(findRunLineHeadings(t).map((h) => h.title), ['Cake Heist!', 'The Polite Mole']);
  assert.deepEqual(findRunLineHeadings(t.replace(/^.*stars out of five\)$/gm, 'Plain words follow.')), []);
});
