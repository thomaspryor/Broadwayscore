// BRO-9446: closure eligibility (show-run-phase) is separate from recency (age).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
// Fixture shows (never the live data/shows.json): one old running show, one settled closed show.
const { useShowsFixture } = require('./shows-json-fixture.js');
process.on('exit', useShowsFixture([
  { id: 'fx-running-2003', status: 'open', openingDate: '2003-10-30' },
  { id: 'fx-settled-2009', status: 'closed', openingDate: '2009-04-01', closingDate: '2009-09-01' },
]));
const { showRunPhase } = require('./show-run-phase.js');
const GT = require('./gap-terminal.js');
const { openDisposition } = require('./gap-open-disposition.js');

const NOW = Date.parse('2026-12-16T00:00:00Z');
const day = (n) => new Date(NOW - n * 86400000).toISOString().slice(0, 10);

test('running, upcoming and unknown shows are never closure-eligible', () => {
  assert.deepEqual(showRunPhase({ status: 'open', openingDate: '2003-10-30' }, NOW), { phase: 'running', closureEligible: false });
  assert.equal(showRunPhase({ status: 'previews', openingDate: '2010-01-01' }, NOW).phase, 'running');
  assert.equal(showRunPhase({ status: 'upcoming', openingDate: '2027-03-01' }, NOW).phase, 'not_open');
  assert.equal(showRunPhase({ status: 'announced' }, NOW).phase, 'not_open');
  assert.equal(showRunPhase(null, NOW).phase, 'unknown');
  assert.equal(showRunPhase({ status: 'closed' }, NOW).phase, 'unknown', 'no dates');
  assert.equal(showRunPhase({ status: 'weird', openingDate: '2001-01-01' }, NOW).phase, 'unknown');
});

test('closed: settled only after opening+730d AND closing+90d; status is primary', () => {
  assert.equal(showRunPhase({ status: 'closed', openingDate: day(731), closingDate: day(91) }, NOW).phase, 'closed_settled');
  assert.equal(showRunPhase({ status: 'closed', openingDate: day(729), closingDate: day(400) }, NOW).phase, 'closed_recent', 'opened under 730d');
  assert.equal(showRunPhase({ status: 'closed', openingDate: day(2000), closingDate: day(89) }, NOW).phase, 'closed_recent', 'closed under 90d');
  assert.equal(showRunPhase({ status: 'closed', openingDate: day(2000), closingDate: day(90) }, NOW).phase, 'closed_recent', 'day 90 is not yet settled');
  // 367 real closed shows have no closingDate: status decides
  assert.equal(showRunPhase({ status: 'closed', openingDate: '2009-04-01' }, NOW).phase, 'closed_settled');
  assert.equal(showRunPhase({ status: 'closed', previewsStartDate: '2009-04-01' }, NOW).phase, 'closed_settled', 'previews date when no opening');
});

test('conflicting dates are never eligible (extension / bad data)', () => {
  assert.equal(showRunPhase({ status: 'closed', openingDate: '2010-01-01', closingDate: '2027-06-01' }, NOW).phase, 'unknown', 'closed with a future closing date');
  assert.equal(showRunPhase({ status: 'closed', openingDate: '2010-01-01', closingDate: '2009-01-01' }, NOW).phase, 'unknown', 'closed before opening');
  assert.equal(showRunPhase({ status: 'open', openingDate: '2010-01-01', closingDate: '2011-01-01' }, NOW).closureEligible, false, 'status open wins over a past closing date');
});

test('validateTerminal refuses a record when the show is not closure-eligible', () => {
  const review = { outletId: 'alive', url: 'https://example.com/r' };
  review.textUnrecoverable = GT.buildTerminalRecord({ review, reason: 'URL_DEAD_NO_ARCHIVE', evidence: ['url dead (http_404)'], decidedBy: 'owner', approvedBy: 'owner: yes' });
  assert.equal(GT.validateTerminal(review, { recency: 'historic', closureEligible: true }).valid, true);
  assert.deepEqual(GT.validateTerminal(review, { recency: 'historic', closureEligible: false }), { valid: false, reason: 'not_closure_eligible' });
});

test('protected classes are one list and include the operational states', () => {
  for (const c of ['GARBAGE_PAGE', 'NEVER_FETCHED', 'BLOCKED', 'DEFERRED', 'UNCLASSIFIED']) assert.ok(GT.PROTECTED_GAP_CLASSES.includes(c), c);
  assert.ok(!GT.PROTECTED_GAP_CLASSES.includes('URL_WRONG_PAGE'), 'closes once URL_FIND has run to the end');
});

test('an exhausted row on an old still-running show is rechecked, not offered for write-off', () => {
  const skipped = [{ strategy: 'URL_FIND', reason: 'url_find_exhausted' }, { strategy: 'ARCHIVE', reason: 'abandoned' }];
  assert.equal(openDisposition({ strategy: null, recency: 'historic', closureEligible: true, skipped }).disposition, 'given_up_historic');
  assert.equal(openDisposition({ strategy: null, recency: 'historic', closureEligible: false, skipped }).disposition, 'recheck_recent');
  assert.equal(openDisposition({ strategy: null, recency: 'historic', skipped }).disposition, 'given_up_historic', 'rows without the field keep old behaviour');
});

test('callers without show context (incomplete-reason, outlet-fulltext) get the veto via review.showId', () => {
  const mk = (showId) => { const r = { showId, outletId: 'alive', url: 'https://example.com/r', contentTier: 'excerpt' }; r.textUnrecoverable = GT.buildTerminalRecord({ review: r, reason: 'URL_DEAD_NO_ARCHIVE', evidence: ['url dead (http_404)'], decidedBy: 'owner', approvedBy: 'owner: yes' }); return r; };
  assert.deepEqual(GT.validateTerminal(mk('fx-running-2003')), { valid: false, reason: 'not_closure_eligible' });
  assert.equal(GT.validateTerminal(mk('fx-settled-2009')).valid, true);
  assert.equal(GT.validateTerminal(mk('fx-not-in-shows')).valid, true, 'unknown show id: no veto at this layer');
  const { classifyIncompleteReason } = require('./incomplete-reason.js');
  assert.notEqual(classifyIncompleteReason(mk('fx-running-2003'), null).incompleteReason, 'permanently_unavailable', 'collector no longer skips a running show');
  assert.equal(classifyIncompleteReason(mk('fx-settled-2009'), null).incompleteReason, 'permanently_unavailable');
});
