// BRO-10355: the Dec 30 digest listed "PLAYREOPENED" twice, worded two ways. Both quoted the same line of the report.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { dedupeProblems } = createRequire(import.meta.url)('../../scripts/lib/inbox-check-handoff.js');

const LABEL_A = "The production-type label for Degenerates reads 'PLAYREOPENED' with no space, while every other compound label in the report uses spaces (like 'BWAY PLAYREVIVAL' or 'OFF-BWAY PLAY'). Two tags appear to have been joined together, so the label displays incorrectly on the site.";
const LABEL_B = "The production category for Degenerates is displaying as 'PLAYREOPENED' instead of two separate labels, meaning the word 'PLAY' and the word 'REOPENED' have been run together with no space or divider between them.";
const quote = 'PLAYREOPENED Reopened Tue Dec 15';

test('one finding worded two ways, quoting the same line, is listed once', () => {
  assert.equal(dedupeProblems([{ text: LABEL_A, evidence: quote }, { text: LABEL_B, evidence: `${quote} ` }]).length, 1);
});

test('two problems about one line of the report stay two', () => {
  assert.equal(dedupeProblems([{ text: LABEL_A, evidence: quote }, { text: LABEL_B, evidence: 'another line' }]).length, 2);
  assert.equal(dedupeProblems([{ text: LABEL_A }, { text: LABEL_B }]).length, 2, 'no quote is not a match');
  const row = 'Degenerates 85 Opened Dec 15 Playwrights Horizons';
  assert.equal(dedupeProblems([{ text: 'Degenerates shows the wrong critic score.', evidence: row }, { text: 'Degenerates shows the wrong venue.', evidence: row }]).length, 2);
  assert.equal(dedupeProblems([{ text: '"Degenerates" shows the wrong critic score.', evidence: row }, { text: '"Degenerates" shows the wrong venue.', evidence: row }]).length, 2);
  assert.equal(dedupeProblems([{ text: LABEL_A, evidence: quote }, { text: 'Degenerates reopened on December 15 but its critic score is missing from the page.', evidence: quote }]).length, 2);
});
