// BRO-9676 (2026-12-30): the model vote moved real reviews onto the run they saw, and the date rule called them leaks
// because another run of the title opened the same week. A vote about this text wins, but only inside a known run.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { makeClassAVeto, isClassAExempt } = require('./cross-market-contamination.js');
const { approvedFixBinding } = require('./approved-fix-flag.js');
const { parseDate } = require('./date-utils.js');

const broadway = { id: 'hamilton-2015', title: 'Hamilton', category: 'broadway', venue: 'Richard Rodgers Theatre', openingDate: '2015-08-06', closingDate: null, status: 'open' };
const chicago = { id: 'hamilton-regional-2016', title: 'Hamilton', category: 'regional', venue: 'CIBC Theatre, Chicago, IL', openingDate: '2016-10-19', closingDate: '2020-01-05', status: 'closed' };
const base = { outletId: 'exeunt-magazine', url: 'https://example.com/hamilton', publishDate: '2016-10-31', fullText: 'Hamilton at the Richard Rogers Theatre still rocks.' };
const voted = (over = {}, vote = {}) => {
  const d = { ...base, ...over };
  d.approvedFixes = [{ field: 'wrongProduction', newValue: false, by: 'held-out-settler', votes: { openai: 'review', gemini: 'review' }, boundTo: approvedFixBinding(d), ...vote }];
  return d;
};
const isLeak = (d, show = {}) => { const own = { ...broadway, ...show }; return makeClassAVeto([own, chicago], parseDate)(d, own); };

test('a vote that this text reviews this run beats a date coincidence', () => {
  assert.equal(isLeak(base), true, 'dates alone still trip the rule');
  assert.equal(isLeak(voted()), false);
  assert.equal(isLeak(voted({}, { votes: { review: 3 } })), false, 'the older tally shape');
  assert.equal(isClassAExempt(broadway, base.publishDate, parseDate, { data: voted(), shows: [broadway, chicago] }), true, 'write guards agree');
});

test('nothing less than a live, unanimous vote inside a known run counts', () => {
  assert.equal(isLeak({ ...voted(), fullText: 'Another article.' }), true, 'the text changed since the vote');
  assert.equal(isLeak(voted({}, { boundTo: undefined })), true, 'no record of what was judged');
  assert.equal(isLeak(voted({}, { votes: { openai: 'review' } })), true, 'one model');
  assert.equal(isLeak(voted({}, { votes: { openai: 'review', gemini: 'review', claude: 'other_production' } })), true);
  assert.equal(isLeak(voted({}, { votes: { review: 2, not_review: 1 } })), true);
  assert.equal(isLeak(voted({}, { by: 'live-wrong-production-settler' })), true);
  assert.equal(isLeak(voted({ wrongProduction: true })), true, 'flagged again since');
  assert.equal(isLeak(voted({}), { status: 'closed' }), true, 'closed with no closing date (The Constant Wife, Stratford 2025)');
  assert.equal(isLeak(voted({}), { status: 'closed', closingDate: '2016-09-01' }), true, 'after the run');
  assert.equal(isLeak(voted({}, { judgedShowId: 'hamilton-2015' })), false);
  assert.equal(isLeak(voted({}, { judgedShowId: 'hamilton-regional-2016' })), true, 'the vote was about another page, then the file was refiled');
  assert.equal(isLeak(voted({}, { votes: { openai: 'review', gemini: 'review', claude: 'other' } })), true, 'a two-to-one move');
  assert.equal(isClassAExempt(broadway, '2015-01-01', parseDate, { data: voted(), shows: [broadway, chicago] }), false, 'the date being checked decides, not the stored one');
  const later = voted();
  later.approvedFixes.push({ field: 'wrongProduction', newValue: true, by: 'bro-1' });
  assert.equal(isLeak(later), true, 'a later fix undid the vote');
});
