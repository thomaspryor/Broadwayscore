import test from 'node:test';
import assert from 'node:assert/strict';
import { firstSentence } from '../../src/lib/formatting';

test('firstSentence keeps a whole entry time (BRO-10235)', () => {
  assert.equal(firstSentence('Opens 9 a.m. to 3 p.m. day before. Winners drawn at 4 PM.'), 'Opens 9 a.m. to 3 p.m. day before');
  assert.equal(firstSentence('Lottery opens 9 AM day prior, closes 3 PM day prior.'), 'Lottery opens 9 AM day prior, closes 3 PM day prior');
  assert.equal(firstSentence('Opens 9 a.m. ET, closes 3 p.m. Monday to Friday. Free.'), 'Opens 9 a.m. ET, closes 3 p.m. Monday to Friday');
  assert.equal(firstSentence('Thursdays at 10 AM'), 'Thursdays at 10 AM');
});
