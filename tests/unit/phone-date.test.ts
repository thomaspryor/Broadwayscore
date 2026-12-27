// Score-rail review card (2026-12-07): phones show a short date on the header
// line so the outlet name keeps its room. Guards the shortening rules.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { phoneDate } from '../../src/lib/date-utils';

const y = 2026; // pinned so the test does not change on Jan 1

test('this year drops the year', () => {
  assert.equal(phoneDate(`Nov 4, ${y}`, y), 'Nov 4');
});
test('older years become month + two-digit year, no day', () => {
  assert.equal(phoneDate('Aug 7, 2015', y), 'Aug ’15');
  assert.equal(phoneDate('Dec 31, 1999', y), 'Dec ’99');
});
test('month-only dates shorten the year too', () => {
  assert.equal(phoneDate('Mar 2016', y), 'Mar ’16');
  assert.equal(phoneDate(`Mar ${y}`, y), 'Mar');
});
test('empty and unparseable labels pass through', () => {
  assert.equal(phoneDate(''), '');
  assert.equal(phoneDate('Spring'), 'Spring');
});
test('a year boundary: last year keeps its year', () => {
  assert.equal(phoneDate('Dec 30, 2026', 2027), 'Dec \u201926');
});
