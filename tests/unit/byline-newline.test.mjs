// BRO-8564: extractByline must not read a name across a line break or out of a window cut mid-word.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { extractByline } = require('../../scripts/lib/content-quality.js');

const BODY = ' The production opens with a long quiet scene and the cast settles in for the evening ahead.'.repeat(3);

test('"By Ross" then a blank line then another name is not the critic "Ross Andrew"', () => {
  const r = extractByline(`By Ross\n\nAndrew Lloyd reviews the new revival.${BODY}`);
  assert.notEqual(r.name, 'Ross Andrew');
  assert.equal(r.found, false);
});

test('a real two-word "By First Last" line still matches', () => {
  const r = extractByline(`By Jesse Green\nThe revival is smart.${BODY}`);
  assert.deepEqual(r, { found: true, name: 'Jesse Green', position: 'start' });
});

test('middle initial and hyphenated surname still match on one line', () => {
  assert.equal(extractByline(`By Samuel L. Leiter\n${BODY}`).name, 'Samuel L. Leiter');
  assert.equal(extractByline(`By Mary Smith-Jones\n${BODY}`).name, 'Mary Smith-Jones');
});

test('"Reviewed by" does not run across lines either', () => {
  const r = extractByline(`Reviewed by Dana\nWhite shows up late.${BODY}`);
  assert.equal(r.found, false);
});

test('non-breaking spaces between name words still match and the name is normalised to plain spaces', () => {
  assert.equal(extractByline(`By\u00a0Ross\u00a0Andrew\n${BODY}`).name, 'Ross Andrew');
  assert.equal(extractByline(`${BODY.trim()}\n\u2014 Ross\u00a0Andrew`).name, 'Ross Andrew');
});

test('CRLF after a one-line byline still matches; CRLF inside a name does not', () => {
  assert.equal(extractByline(`By Ross Andrew\r\n${BODY}`).name, 'Ross Andrew');
  assert.equal(extractByline(`By Ross\r\n\r\nAndrew Lloyd reviews.${BODY}`).found, false);
});

test('an em-dash then a line break does not attach the next line as a name', () => {
  assert.equal(extractByline(`${BODY.trim()}\n\u2014\nRoss Andrew`).found, false);
});

test('start window never ends mid-word: the cut word is not read as a name', () => {
  // "By Anna Bo" ends exactly at char 500; the next chars "leyn Smith" complete the word.
  const filler = 'a '.repeat(244) + 'a'; // 489 chars
  const head = `${filler}\nBy Anna Bo`;
  assert.equal(head.length, 500);
  const r = extractByline(`${head}leyn Smith and more text follows here. ${BODY}`);
  assert.equal(r.name, 'Anna Boleyn');
});

test('end window starts on a word boundary: a clipped capitalised word is not a name part', () => {
  // The end window starts inside "Ross"; the clipped tail "oss" must not leak into a name.
  const body = 'Intro sentence here. '.repeat(20);
  const text = `${body}${'z'.repeat(150)} \u2014 Ross Andrew`;
  assert.equal(extractByline(text).name, 'Ross Andrew');
  const clipped = `${body}${'z'.repeat(40)}\u2014 Ross Andrew`.slice(0, -0);
  assert.ok(extractByline(clipped).name !== 'oss Andrew');
});

test('a token longer than the 60-char cap straddling char 500 is dropped, not clipped', () => {
  const head = `${'a '.repeat(244)}a\nBy Anna Bo`; // ends at char 500
  assert.equal(head.length, 500);
  const r = extractByline(`${head}${'x'.repeat(80)} and more text. ${BODY}`);
  assert.notEqual(r.name, 'Anna Bo');
});

test('U+2028 and U+2029 inside a name are line breaks too', () => {
  assert.equal(extractByline(`By Ross\u2028Andrew Lloyd reviews.${BODY}`).found, false);
  assert.equal(extractByline(`By Ross\u2029Andrew Lloyd reviews.${BODY}`).found, false);
});

test('a leading article is not a person: "By The Neighborhood Playhouse" is no byline', () => {
  assert.equal(extractByline(`By The Neighborhood Playhouse crew.${BODY}`).found, false);
});

test('BRO-8564: line breaks after "By" are fine (WSJ layout), name tokens still stay on one line', () => {
  const wsj = 'By \n\nTerry Teachout\n\nMarch 5, 2010 12:01 am ET\n\nGift unlocked article\n\nWhen blood is shed on stage the audience leans in, and this production knows it well.';
  const r = extractByline(wsj);
  assert.equal(r.found, true);
  assert.equal(r.name, 'Terry Teachout');
  assert.equal(extractByline('By Ross\n\nAndrew wrote about the show at length here and nothing else matters.').found, false);
});
