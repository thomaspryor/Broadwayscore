// BRO-10282: Louise Penn's site has a team, and every post sits under one account. The writer is named only in the
// intro line. Without this reader nine colleagues' reviews were credited to Louise.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { extractBylineFromText, printedBylineOverride, extractGuestHandoff } = require('./byline-from-text.js');
const { postCritic } = require('../poll-loureviews.js');
const read = (t) => (extractBylineFromText('loureviews', t) || {}).name || null;

const CASES = [
  ['The play features a strong ensemble. Helena Featherstone went along to review this gritty play for us. It opens on a lab.', 'Helena Featherstone'],
  ['Fragile line between illusion and truth. Guest reviewer Alexa Gardner headed to the Apollo Theatre for us. There is a challenge.', 'Alexa Gardner'],
  ['A different future. Claire Hogan heads out for us to check out the show. If you love the book', 'Claire Hogan'],
  ['A little different. Alexa Gardner explores this play, "loosely based on" the stories.', 'Alexa Gardner'],
  ['The tour stops off this week – Helen Cox went to check it out for us. Directed by', 'Helen Cox'],
  ['Set during the 1964 space race. Linnie Reedman headed over to the Royal Court to see it. I spent', 'Linnie Reedman'],
];
test('the colleague named in the intro is the critic, and replaces a stored Louise Penn', () => {
  for (const [text, name] of CASES) {
    assert.equal(read(text), name);
    assert.equal(printedBylineOverride('loureviews', text, 'https://loureviews.blog/x', 'Louise Penn'), name);
    assert.equal(postCritic(`<p>${text}</p>`), name);
  }
});
test('a new guest is read when the line says "for us"', () => {
  assert.equal(read('A new musical. Priya Nair went along to see it for us. The set'), 'Priya Nair');
});
test("Louise's own review stays hers; performers and characters are not critics", () => {
  for (const t of [
    'I went along to the Old Vic last night. Sarah Ruhl heads to London with a new play this spring.',
    'Imelda Staunton takes the lead and reviews her options in a fine second act.',
    'Lucy Kirkwood explores what the climate crisis means for us. A timely play.',
    'Sarah Lancashire takes the lead, a treat for us in the stalls.',
    'Sarah Lancashire heads the cast, a treat for us in the stalls.',
    'Writer Ryan Calais Cameron reports the scene for us.',
    'Mary Bennet visits Pemberley. Helen Coxon went to the ball.',
  ]) { assert.equal(read(t), null); assert.equal(postCritic(t), 'Louise Penn'); }
  assert.equal(extractGuestHandoff('Judi Dench went on for us all to see.'.replace('for us all', 'there')), null);
});

test('a page header that ends in "review" does not swallow the line naming the critic (BRO-10335)', () => {
  const t = 'Posted in Theatre Musical review: The Bodyguard at New Wimbledon Theatre Author: Louise Penn Published Date: February 17, 2026 The show stops off at New Wimbledon Theatre, and Helen Cox went along to report on how it stands up.';
  assert.equal(read(t), 'Helen Cox');
});
test('a closing "Reviewer:" line counts for a listed team member only', () => {
  assert.equal(read('A night of dance. It runs until May. Reviewer: Helen Cox Image credit: Someone'), 'Helen Cox');
  assert.equal(read('A night of dance. It runs until May. Reviewer: Some Stranger said so in the programme notes'), null);
});
