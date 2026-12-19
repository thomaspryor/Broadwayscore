/**
 * BRO-9310: a title that repeats a word ("Love, Love, Love") passed every
 * Theatre Record title check on any single "love". The Dec 14 2026 run on
 * 2010-13 gave Love, Love, Love (Royal Court 2012) 23 reviews of other shows
 * from its issue. Synthetic prose only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { mentionsTitle, filterByTitle } = require('./tr-pdf-parse.js');
const { checkWrongShowMentionGuard } = require('./tr-wrongshow-guard.js');

const STRAY = 'The production at the Almeida is a love story told with real care, and the cast play it on a bare stage. Love is the theme and love the cure; the director keeps it moving.';
const REAL = "Mike Bartlett's Love, Love, Love at the Royal Court follows a couple from 1967 to now. The production is sharp and the cast excellent throughout the evening.";
const show = { title: 'Love, Love, Love' };

test('BRO-9310: a repeated-word title needs the whole title, not one of its words', () => {
  assert.equal(mentionsTitle(STRAY, show.title), false);
  assert.equal(mentionsTitle(REAL, show.title), true);
  const kept = filterByTitle([{ fullText: STRAY }, { fullText: REAL }], show.title);
  assert.deepEqual(kept.map(r => r.fullText), [REAL]);
  assert.equal(checkWrongShowMentionGuard(show, STRAY).fails, true);
  assert.equal(checkWrongShowMentionGuard(show, REAL).fails, false);
});

test('BRO-9310: titles without a repeated word keep their old rules', () => {
  const text = 'The new staging of The Book of Mormon at the Prince of Wales theatre; the musical cast is superb and Mormon jokes land.';
  assert.equal(mentionsTitle(text, 'The Book of Mormon'), true);
  assert.equal(checkWrongShowMentionGuard({ title: 'The Book of Mormon' }, text).fails, false);
  // A distinctive repeated word keeps the old rule (critics shorten the title).
  assert.equal(mentionsTitle('Promises are kept in this production at the theatre.', 'Promises, Promises'), true);
  assert.equal(mentionsTitle('Promises, Promises returns; the production and cast shine on stage.', 'Promises, Promises'), true);
});

test('BRO-9310: a title repeating one of several words counts each word once', () => {
  const text = 'Tina is back at the Aldwych; the musical cast lifts the production and the Turner songs.';
  assert.equal(mentionsTitle(text, 'Tina: The Tina Turner Musical'), true);
  assert.equal(mentionsTitle('Tina was there. The production cast was fine.', 'Tina: The Tina Turner Musical'), false);
  assert.equal(checkWrongShowMentionGuard({ title: 'Woody Sez, The Life & Music of Woody Guthrie' }, 'Woody Sez arrives at the Arts; the cast plays Guthrie songs.').fails, false);
});

test('BRO-9310: a repeated-word title named only at the tail is another review', () => {
  const tail = 'The production at the Almeida is a quiet chamber piece; the cast and the director keep it moving with real love. ' + 'It runs long and the second act sags badly. '.repeat(6) + 'Not since Love, Love, Love has a family drama hit this hard.';
  assert.deepEqual(filterByTitle([{ fullText: tail }], 'Love, Love, Love'), []);
});

test('BRO-9310: short repeated titles and partial repeats (review panel)', () => {
  // Short words: every check must still demand the whole title.
  const goStray = 'Let us go to the Almeida, where the production and cast go far; go see it on stage.';
  assert.equal(mentionsTitle(goStray, 'Go, Go, Go'), false);
  assert.equal(checkWrongShowMentionGuard({ title: 'Go, Go, Go' }, goStray).fails, true);
  assert.deepEqual(filterByTitle([{ fullText: goStray }], 'Go, Go, Go'), []);
  const goReal = 'Go, Go, Go opens at the Bush; the production and cast are lively on stage.';
  assert.equal(checkWrongShowMentionGuard({ title: 'Go, Go, Go' }, goReal).fails, false);
  // Partial repeat: "Tina ... Turner" with no "musical" still counts (3 of 4 title words).
  assert.equal(mentionsTitle('Tina returns to the Aldwych; the Turner songs carry the production.', 'Tina: The Tina Turner Musical'), true);
  // Diacritics fold on both sides.
  assert.equal(mentionsTitle('Cafe Cafe opens at the Gate; the cast shine.', 'Café, Café'), true);
  // Back-to-back whole titles count twice.
  const { computeMentionCounts } = require('./tr-wrongshow-guard.js');
  assert.equal(computeMentionCounts(show, 'Love, Love, Love. Love, Love, Love.').mentions, 2);
});

test('BRO-9310: only a title that repeats one common word needs the whole title', () => {
  // A distinctive repeated word: critics write "Lemons", and that is enough.
  const lemons = 'Lemons is a two-hander at the Harold Pinter; the production and cast are fine. Lemons runs 90 minutes, and Lemons rewards attention.';
  assert.equal(checkWrongShowMentionGuard({ title: 'Lemons Lemons Lemons Lemons Lemons' }, lemons).fails, false);
  // Different words around a repeat: not a repeated-word title.
  const man = 'Man to Man returns to the Royal Court; the production and cast are superb on this stage.';
  assert.equal(checkWrongShowMentionGuard({ title: 'Man to Man' }, man).fails, false);
  assert.equal(mentionsTitle(man, 'Man to Man'), true);
});
