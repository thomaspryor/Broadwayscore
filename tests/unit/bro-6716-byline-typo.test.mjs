// BRO-6716: a byline that misprints the file's own critic by one letter is the same critic.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { matchesCritic } = require('../../scripts/lib/content-quality.js');
const { FIELD_VALUE_CHECKS } = require('../../scripts/lib/review-field-edit.js');

test('matchesCritic: one dropped or added interior first-name letter, same surname', () => {
  assert.equal(matchesCritic('Emly Chackerian', 'Emily Chackerian'), true);
  assert.equal(matchesCritic('Emily Chackerian', 'Emly Chackerian'), true);
  assert.equal(matchesCritic('Allan Ruck', 'Alan Ruck'), true);
  // Sara/Sarah is an end edit, held as another name by design.
  assert.equal(matchesCritic('Sara Holdren', 'Sarah Holdren'), false);
});

test('matchesCritic: a swapped letter, a short name, or another surname is another person', () => {
  assert.equal(matchesCritic('Mary Smith', 'Mark Smith'), false);
  for (const [a, b] of [['Eric', 'Erica'], ['Alan', 'Alana'], ['Jess', 'Jesse'], ['Jean', 'Jeane'], ['Mike', 'Mikel'], ['Lisa', 'Elisa']]) {
    assert.equal(matchesCritic(`${a} Smith`, `${b} Smith`), false, `${a}/${b} is an edge edit`);
  }
  assert.equal(matchesCritic('Ann Lee', 'Anne Lee'), false);
  assert.equal(matchesCritic('Jessie Green', 'Jesse Brown'), false);
  assert.equal(matchesCritic('Sally Rooney', 'Rachel Cunliffe'), false);
});

test('fullTextWrongAuthor clear: allowed when the flagged byline is the critic misprinted, refused for a real other author', () => {
  const body = 'By Emly Chackerian. ' + 'A real review body. '.repeat(40);
  const typo = { criticName: 'Emily Chackerian', fullText: body, fullTextWrongAuthor: true,
    _authorMismatch: 'Byline at start: "Emly Chackerian", expected "Emily Chackerian"' };
  assert.equal(FIELD_VALUE_CHECKS.fullTextWrongAuthor(false, typo), null);
  const other = { ...typo, criticName: 'Rachel Cunliffe', fullText: 'By Sally Rooney. ' + 'x '.repeat(400),
    _authorMismatch: 'Byline says Sally Rooney, file says rachel-cunliffe' };
  assert.notEqual(FIELD_VALUE_CHECKS.fullTextWrongAuthor(false, other), null);
});
