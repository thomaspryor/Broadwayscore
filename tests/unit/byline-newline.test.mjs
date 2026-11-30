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

test('a start window cut at 500 chars never yields a partial word ("The Nei")', () => {
  const lead = 'x'.repeat(0) + 'Some opening paragraph about the season. '.repeat(11); // ~451 chars
  const text = `${lead}\nBy The Neighborhood Playhouse crew tonight.${BODY}`;
  const r = extractByline(text);
  assert.notEqual(r.name, 'The Nei');
});

test('a name straddling the 500-char edge is read whole or not at all', () => {
  const pad = 'a'.repeat(490);
  const text = `${pad}\nBy Jesse Green\n${BODY}`;
  const r = extractByline(text);
  assert.ok(!r.found || r.name === 'Jesse Green', `got ${r.name}`);
});
