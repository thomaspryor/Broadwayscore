// Critic quotes cut at an abbreviation (BRO-10025): quotes ended "...author
// J.K." or opened just after "T.S.". Synthetic text, no review prose. The real
// extractExcerptFromFullText is covered in review-pullquotes.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const guards = require('./pull-quote-guards.js');
const { repairAbbreviationCut } = require('./pull-quote-guards.js');

test('a quote ending at an abbreviation is finished from the source', () => {
  for (const [quote, rest] of [
    ['The tester came home early that day to read the author J.K.', ' Tester wrote on.'],
    ['The tester came home early that day to read the author J. K.', ' Tester wrote on.'],
    ['The tester came home early that day to read the author J.', ' Tester wrote on.'],
    ['Midway through the test, the tester asks for the good Dr.', ' Tester by name.'],
    ['The new test production, neatly directed by Anna D.', ' Tester, is fine.'],
    ['What the test gets is a long and even match of red vs.', ' blue all night.'],
    ['The test is a hit that had its first staging in the U.K.', ' test season.'],
  ]) {
    assert.equal(repairAbbreviationCut(quote, `Before. ${quote}${rest} After it.`), quote + rest);
  }
});

test('a quote starting after an abbreviation gets its opening back', () => {
  const src = 'Intro here. The brand new test–T.S. Tester musical is sitting in a plain grey box. More.';
  assert.equal(
    repairAbbreviationCut('Tester musical is sitting in a plain grey box.', src),
    'The brand new test–T.S. Tester musical is sitting in a plain grey box.',
  );
});

test('page furniture is not pulled in; the broken sentence is dropped', () => {
  const good = 'The staging is a marvel from first to last, and the cast is superb.';
  const src = `Photo by Test T. Tester is on the page. ${good} Bye.`;
  assert.equal(repairAbbreviationCut(`Tester is on the page. ${good}`, src), good);
});

test('a completed sentence that is too long is dropped', () => {
  const good = 'The staging is a marvel from first to last, and the cast is superb.';
  const src = `${good} It is by J.K. Tester ${'and so on '.repeat(40)}now.`;
  assert.equal(repairAbbreviationCut(`${good} It is by J.K.`, src), good);
});

test('real endings and unknown quotes are left alone', () => {
  for (const quote of [
    'This is a lavish and very loud Show with a capital S.',
    'For me the whole evening was something of a letdown after Act I.',
    'I would gladly go back tomorrow and see The King and I.',
    'It played to packed houses on both coasts of the U.S.',
    'It opened earlier in San Diego and then in Washington, D.C.',
    'The show is in a handsome old house at 235 W 44th St.',
  ]) assert.equal(repairAbbreviationCut(quote, `Before. ${quote} The set is fine.`), quote);
  assert.equal(repairAbbreviationCut('Not in the source, by J.K.', 'Something else.'), 'Not in the source, by J.K.');
});

test('initials that may be a real ending never lose the sentence', () => {
  const q = 'The staging is plain. The test story is thin and it never leaves the U.S.';
  assert.equal(repairAbbreviationCut(q, `${q} Broadway ${'and so on '.repeat(40)}now.`), q);
});

test('a lone broken sentence that cannot be finished is refused', () => {
  const q = 'The tester came home early that day to read the author J.K.';
  assert.equal(repairAbbreviationCut(q, `${q} Tester ${'and so on '.repeat(40)}now.`), null);
});

test('normal prose opening with "By" is kept; a stray closing quote is not pulled in', () => {
  const tail = 'Tester is home and the plain grey box is open once again.';
  assert.equal(repairAbbreviationCut(tail, `Intro. By the end of it, Dr. ${tail}`), `By the end of it, Dr. ${tail}`);
  assert.equal(repairAbbreviationCut(tail, `Intro. even worse” said Dr. ${tail}`), null);
});

test('an ambiguous ending followed by a lowercase word is a cut, not an ending', () => {
  const good = 'The staging is a marvel from first to last, and the cast is superb.';
  const q = `${good} Over the desk hangs a plain U.S.`;
  assert.equal(repairAbbreviationCut(q, `${q} flag ${'and so on '.repeat(40)}now.`), good);
});

test('a letter that is itself the last word is a real ending', () => {
  for (const quote of [
    'This is loud old-fashioned light entertainment with a capital E.',
    'What I needed right now was a large and very strong dose of F-U-N.',
    'The whole town came out again for the one and only Miss M.',
  ]) assert.equal(repairAbbreviationCut(quote, `Before. ${quote} Tester sat down.`), quote);
});

test('the snap to source sentences does not stop at joined initials', () => {
  const src = `The room is grey. The test is a plain and tidy evening for the whole family, staged by the busy director T.J. Tester and a small crew. ${'It is long. '.repeat(60)}`;
  const out = guards.snapToSourceSpan('The test is a plain and tidy evening for the family, staged by the busy director.', src);
  assert.match(out, /director T\.J\. Tester and a small crew\.$/);
  const two = guards.fittingSourceSentences('It is a brilliant and compelling night all over the U.S. Audiences will find this a joyous and thrilling evening.');
  assert.equal(two.length, 2);
});
