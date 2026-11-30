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

test('non-breaking spaces between name words still match (old \\s did)', () => {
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

test('end window starts on a word boundary: a clipped first word is not a name part', () => {
  const tail = 'z'.repeat(150) + ' \u2014 Ross Andrew';
  const text = 'Intro sentence here. '.repeat(20) + tail;
  assert.equal(extractByline(text).name, 'Ross Andrew');
});

test('wholeWordHead extension is capped on a long unbroken run', () => {
  const r = extractByline('a'.repeat(5000) + ' By Jesse Green');
  assert.equal(r.found, false);
});

test('a name straddling the 500-char edge is read whole or not at all', () => {
  const text = `${'a'.repeat(490)}\nBy Jesse Green\n${BODY}`;
  const r = extractByline(text);
  assert.ok(!r.found || r.name === 'Jesse Green', `got ${r.name}`);
});
