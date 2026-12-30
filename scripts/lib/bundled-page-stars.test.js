'use strict';
// LIVE-DATA-LANE: the star extractor loads show titles from data/shows.json through known-show-titles.
const test = require('node:test');
const assert = require('node:assert');
const { extractScore } = require('./score-extractors');

// BRO-8973: Mail on Sunday prints two shows on one page; Bagdad Cafe was given Hymn's 5/5.
const PAGE = `Hymn, Almeida Theatre, London Until August 13 ★★★★★\n\nBagdad Cafe, The Old Vic, London Until August 21 ★★★☆☆\n\n${'Lester sings and dances. '.repeat(20)}`;

test('bundled Mail page: the star is attributed by title', () => {
  assert.strictEqual(extractScore('', PAGE, 'mail-on-sunday', 'Bagdad Cafe').originalScore, '3/5 stars');
  assert.strictEqual(extractScore('', PAGE, 'daily-mail', 'Hymn').originalScore, '5/5 stars');
});

test('bundled Mail page: no title match means no rating, never the first one', () => {
  assert.strictEqual(extractScore('', PAGE, 'mail-on-sunday', 'Constellations'), null);
});

test('the newsletter advert between heading and stars does not hide the heading', () => {
  const page = `People, Places And Things\nTrafalgar Theatre, London Until August 10, 2hrs 20mins\n\nYour weekly entertainment guide to the best TV, direct to your inbox\n\n★★★★★\n\nHamlet\nYoung Vic, London\n\n★★☆☆☆\n\n${'Words. '.repeat(40)}`;
  assert.strictEqual(extractScore('', page, 'mail-on-sunday', 'People, Places and Things').originalScore, '5/5 stars');
});

test('a show named only in its own body never takes the next heading\'s stars', () => {
  const page = `Marjorie Prime (Menier) Verdict: puzzling ★★★☆☆\n\nMy mother said the mother was a robot. ${'Words. '.repeat(40)}\n\nFarm Hall (Jermyn Street) Verdict: fallout ★★★★☆\n\n${'Words. '.repeat(20)}`;
  assert.strictEqual(extractScore('', page, 'daily-mail', 'Mother'), null);
});

test('a single-rating Mail page still reads its star', () => {
  assert.strictEqual(extractScore('', `Bagdad Cafe ★★★☆☆\n\n${'Fine. '.repeat(50)}`, 'mail-on-sunday', 'Bagdad Cafe').originalScore, '3/5 stars');
});

test('the show named inside another headline or credit line never takes those stars', () => {
  const kidnap = `Oliver! (Festival Theatre) Verdict: Dickens ★★★★★\n\nBoyband kidnap musical pops with energy\n\nFangirls (Lyric Hammersmith) Verdict: Poppy fun ★★★☆☆\n\n${'Words. '.repeat(40)}`;
  assert.strictEqual(extractScore('', kidnap, 'daily-mail', 'Kidnap'), null);
  assert.strictEqual(extractScore('', kidnap, 'daily-mail', 'Fangirls').originalScore, '3/5 stars');
  // Two shows that happen to share a rating are still two shows.
  const michael = `The Lion King\nThe Lowry\n★★★★☆\n\nPrudencia Hart\nRoyal Exchange\n★★★★☆\n\nMichael Smith directs. ${'Words. '.repeat(40)}`;
  assert.strictEqual(extractScore('', michael, 'mail-on-sunday', 'Michael'), null);
  assert.strictEqual(extractScore('', michael, 'mail-on-sunday', 'Prudencia Hart').originalScore, '4/5 stars');
});

test('a bundled page that arrives as raw HTML still finds each heading', () => {
  const html = `<p class="x">Hamlet (Old Vic) Verdict: fine ★★★★☆</p><p>${'Words. '.repeat(40)}</p><p>Othello (Globe) Verdict: dull ★★☆☆☆</p>`;
  assert.strictEqual(extractScore(html, '', 'daily-mail', 'Hamlet').originalScore, '4/5 stars');
  assert.strictEqual(extractScore(html, '', 'daily-mail', 'Othello').originalScore, '2/5 stars');
});

test('the last words of one review are not the next one\'s heading', () => {
  const page = `Alpha (Lyric) Verdict: good ★★★★☆\n\nWords words.\n\nMichael Smith directs with flair.\n\nBravo (Old Vic) Verdict: weak ★★☆☆☆\n\n${'Words. '.repeat(40)}`;
  assert.strictEqual(extractScore('', page, 'daily-mail', 'Michael'), null);
  assert.strictEqual(extractScore('', page, 'daily-mail', 'Bravo').originalScore, '2/5 stars');
  const oliver = `Alpha\nLyric\n★★★★☆\n\nWords.\n\nOliver!\nFestival Theatre\n★★★★★\n\n${'Words. '.repeat(40)}`;
  assert.strictEqual(extractScore('', oliver, 'mail-on-sunday', 'Oliver!').originalScore, '5/5 stars');
});
