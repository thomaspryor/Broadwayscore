// BRO-10282: a reader whose facts contradict our record is correcting us, not asking for a show we have.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { factConflicts, datesIn } = require('../../scripts/lib/reader-fact-conflicts.js');
const { planContentRequestActions } = require('../../scripts/lib/content-request-routing.js');
const { isAlreadyInCatalog } = require('../../scripts/lib/feedback-issue-body.js');
const { selectAutoCloseMatch } = require('../../scripts/lib/feedback-proposal.js');

const wrong = { id: 'the-interestings-regional-2027', title: 'The Interestings', type: 'play', venue: 'Berkeley Repertory Theatre, Berkeley, CA', city: 'berkeley-ca', category: 'regional', market: 'regional', status: 'upcoming', openingDate: '2027-01-31', closingDate: '2027-02-17' };
const right = { ...wrong, type: 'musical', previewsStartDate: '2027-01-31', openingDate: '2027-02-17', closingDate: '2027-03-21' };
const ASK = 'Please add The Interestings, a musical at Berkeley Repertory Theatre (Jan 31 to Mar 21, 2027).';

test('a different end date and type keep the report open, at intake and in the planner', () => {
  assert.equal(factConflicts(ASK, wrong).length, 2);
  const a = planContentRequestActions({ message: ASK, show: 'The Interestings', shows: [wrong] });
  assert.equal(isAlreadyInCatalog(a), false);
  assert.match(a[0].reason, /facts differ from ours/);
  assert.deepEqual(selectAutoCloseMatch(ASK, 'The Interestings', [wrong]), []);
});

test('the same ask still closes itself once our record agrees', () => {
  assert.deepEqual(factConflicts(ASK, right), []);
  assert.equal(isAlreadyInCatalog(planContentRequestActions({ message: ASK, show: 'The Interestings', shows: [right] })), true);
});

test('agreeing details are not conflicts', () => {
  for (const m of ['Please add The Interestings', 'I have tickets for Feb 20, please add it', 'It opens February 17, 2027', 'runs 1/31/27 to 3/21/27', 'at Berkley Rep Theatre from 31 January']) {
    assert.deepEqual(factConflicts(m, right), [], m);
  }
});

test('a run that ends or starts on another day inside ours, another theatre, or another type is a conflict', () => {
  assert.equal(factConflicts('Jan 31 - Mar 14, 2027', right).length, 1);
  assert.equal(factConflicts('it plays at the Lyceum Theatre', right).length, 1);
  assert.equal(factConflicts('this play is great', right).length, 1);
});

test('a type word inside the title is not a claim about the type', () => {
  assert.deepEqual(factConflicts('add Lear: A Musical Comedy', { title: 'Lear: A Musical Comedy', type: 'play' }), []);
});

test('dates are read in the forms people type', () => {
  assert.deepEqual(datesIn('Jan 31st, 2027; 3 March; 2027-04-05; 4/9/27').map((d) => [d.year, d.m, d.d]), [[2027, 1, 31], [null, 3, 3], [2027, 4, 5], [2027, 4, 9]]);
});
