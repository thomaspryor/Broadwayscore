/**
 * BRO-9787: showStatusLabel / isShowRunning behaviour for every status the
 * data uses, plus unknown and missing values (blank, never a guessed "Closed").
 *
 * Run: npx tsx --test tests/unit/show-status-label-helper.test.ts
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { showStatusLabel, isShowRunning } from '../../src/lib/show-status-label';

test('every data status has a label in both styles', () => {
  assert.equal(showStatusLabel('open'), 'Now Playing');
  assert.equal(showStatusLabel('previews'), 'In Previews');
  assert.equal(showStatusLabel('upcoming'), 'Upcoming');
  assert.equal(showStatusLabel('announced'), 'Announced');
  assert.equal(showStatusLabel('closed'), 'Closed');
  assert.equal(showStatusLabel('open', 'sentence'), 'Now playing');
  assert.equal(showStatusLabel('previews', 'sentence'), 'In previews');
  assert.equal(showStatusLabel('announced', 'sentence'), 'Announced');
});

test('unknown or missing status is blank, never "Closed"', () => {
  for (const s of [undefined, null, '', 'postponed', 'OPEN']) {
    assert.equal(showStatusLabel(s as string | null | undefined), '', String(s));
    assert.equal(isShowRunning(s as string | null | undefined), false, String(s));
  }
});

test('running means open or previews', () => {
  assert.equal(isShowRunning('open'), true);
  assert.equal(isShowRunning('previews'), true);
  for (const s of ['closed', 'announced', 'upcoming']) assert.equal(isShowRunning(s), false, s);
});
