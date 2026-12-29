// BRO-10189: a closed 2016 run said it "could transfer to Broadway" and that coverage "begins in 2005".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { coverageStartYear, openedBeforeCoverage, usRegionalLine } = createRequire(import.meta.url)('./show-page-lines.js');

test('the coverage box shows only for runs that opened before coverage began', () => {
  assert.equal(openedBeforeCoverage({ category: 'regional', openingDate: '2016-10-19' }), false);
  assert.equal(openedBeforeCoverage({ category: 'broadway', openingDate: '2005-01-02' }), false);
  assert.equal(openedBeforeCoverage({ category: 'broadway', openingDate: '1998-03-19' }), true);
  assert.equal(openedBeforeCoverage({ category: 'west-end', openingDate: '2017-04-01' }), true);
  assert.equal(openedBeforeCoverage({ category: 'west-end', openingDate: '2021-04-01' }), false);
  assert.equal(openedBeforeCoverage({ category: 'broadway', openingDate: null }), false);
  assert.equal(coverageStartYear('west-end'), 2020);
});

test('only a run that has not closed is said to have a transfer ahead of it', () => {
  assert.doesNotMatch(usRegionalLine({ status: 'closed' }), /transfer/);
  assert.match(usRegionalLine({ status: 'open' }), /could transfer/);
});
