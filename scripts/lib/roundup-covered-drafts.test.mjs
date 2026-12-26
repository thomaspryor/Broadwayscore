import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  wasCoveredBySentWeeklyRoundup, pendingInUnsentWeeklyRoundup, roundupCoveredDrafts, lateDatedOpenings, hasTrackerRecord,
} = require('./roundup-covered-drafts.js');

// The real 2026-12-07 West End issue (sent 2026-12-14) that covered Little
// Voice and Monument, trimmed to the fields the rules read (BRO-9409).
const SENT_ISSUE = {
  weekStart: '2026-12-07', edition: 'west-end',
  featuredShowIds: ['the-rise-and-fall-of-little-voice-west-end-2026', 'monument-west-end-2026'],
  sentAt: '2026-12-14 04:50:16.143735+00',
};
const UNSENT_ISSUE = { ...SENT_ISSUE, weekStart: '2026-12-14', sentAt: undefined, featuredShowIds: ['one-day-the-musical-west-end-2026'] };

const we = (id, openingDate, extra = {}) => ({ id, openingDate, category: 'west-end', status: 'open', ...extra });
const draft = (draftId) => ({ completed: true, draftId, draftStatus: 'draft', draftCreatedAt: '2026-12-11T17:11:34.235Z' });
const scored = (showId, n) => Array.from({ length: n }, (_, i) => ({ showId, assignedScore: 70 + (i % 10) }));

test('a sent roundup after press night covers the show', () => {
  assert.equal(wasCoveredBySentWeeklyRoundup([SENT_ISSUE], 'monument-west-end-2026', '2026-12-09'), true);
});

test('an unsent roundup never counts (it deletes drafts)', () => {
  assert.equal(wasCoveredBySentWeeklyRoundup([UNSENT_ISSUE], 'one-day-the-musical-west-end-2026', '2026-12-11'), false);
});

test('a roundup sent before press night (a Coming Up link) never counts', () => {
  const early = { ...SENT_ISSUE, featuredShowIds: ['x-west-end-2026'], sentAt: '2026-12-14 04:50:16+00' };
  assert.equal(wasCoveredBySentWeeklyRoundup([early], 'x-west-end-2026', '2026-12-14'), false);
});

test('a link in a LATER week\'s roundup (catch-up or Coming Up) is not the opening\'s coverage', () => {
  const later = { ...SENT_ISSUE, weekStart: '2026-12-14', sentAt: '2026-12-21 05:00:00+00', featuredShowIds: ['monument-west-end-2026'] };
  assert.equal(wasCoveredBySentWeeklyRoundup([later], 'monument-west-end-2026', '2026-12-09'), false);
});

test('unsent West End drafts covered by a sent roundup are listed; others are not', () => {
  const sentShows = {
    'west-end:monument-west-end-2026': draft('d-mon'),
    'west-end:one-day-the-musical-west-end-2026': draft('d-one'),
    'west-end:monument-west-end-2026+one-day-the-musical-west-end-2026': draft('d-combo'),
    'broadway:some-show-2026': draft('d-bw'),
  };
  const byId = new Map([
    ['monument-west-end-2026', we('monument-west-end-2026', '2026-12-09')],
    ['one-day-the-musical-west-end-2026', we('one-day-the-musical-west-end-2026', '2026-12-11')],
    ['some-show-2026', { id: 'some-show-2026', openingDate: '2026-12-09', category: 'broadway' }],
  ]);
  const out = roundupCoveredDrafts(sentShows, [SENT_ISSUE, UNSENT_ISSUE], byId);
  assert.deepEqual(out.map((g) => g.draftId), ['d-mon']);
});

test('late-dated opening: picked up 3..10 days after opening, once, if ready and uncovered', () => {
  const shows = [
    we('one-day-the-musical-west-end-2026', '2026-12-11'),
    we('monument-west-end-2026', '2026-12-09'),         // covered by the sent roundup
    we('too-few-west-end-2026', '2026-12-11'),          // not ready
    we('drafted-west-end-2026', '2026-12-11'),          // already has a record
    we('old-west-end-2026', '2026-11-30'),              // past the late window
  ];
  const reviews = [
    ...scored('one-day-the-musical-west-end-2026', 34), ...scored('monument-west-end-2026', 17),
    ...scored('too-few-west-end-2026', 5), ...scored('drafted-west-end-2026', 20), ...scored('old-west-end-2026', 30),
  ];
  const sentShows = { 'west-end:drafted-west-end-2026': draft('d1') };
  const run = (iso) => lateDatedOpenings({ shows, sentShows, issues: [SENT_ISSUE], reviews, lookbackDays: 2, nowMs: Date.parse(iso) });
  assert.deepEqual(run('2026-12-13T12:00:00Z'), []);                       // still inside the normal window
  assert.deepEqual(run('2026-12-15T18:00:00Z'), ['one-day-the-musical-west-end-2026']);
  assert.deepEqual(run('2026-12-22T12:00:00Z'), []);                       // 11 days: too late
});

test('tracker records under combo keys count as drafted', () => {
  assert.equal(hasTrackerRecord({ 'west-end:a+b': { draftId: 'd' } }, 'b'), true);
  assert.equal(hasTrackerRecord({ 'west-end:a+b': { draftId: 'd' } }, 'c'), false);
});

test('an overdue-alert stub is not a tracker record (the show stays retryable)', () => {
  assert.equal(hasTrackerRecord({ x: { lastOverdueAlertAt: '2026-12-15T00:00:00Z' } }, 'x'), false);
  assert.equal(hasTrackerRecord({ 'push:x': { pushedAt: 'now', method: 'push' } }, 'x'), false);
  assert.equal(hasTrackerRecord({ x: { draftId: 'd' } }, 'x'), true);
});

// BRO-9683: Cirque Alice (Off West End, opened Tue 2026-12-15) got a one-off
// draft on Sunday 2026-12-20 while that week's roundup sat drafted, unsent.
test('an unsent roundup featuring the show holds back a new one-off', () => {
  const issue = { weekStart: '2026-12-14', edition: 'west-end', featuredShowIds: ['cirque-alice-west-end-2026'] };
  assert.equal(pendingInUnsentWeeklyRoundup([issue], 'cirque-alice-west-end-2026', '2026-12-15'), true);
});

test('no hold when the roundup left the show out, was sent, is another week or Broadway', () => {
  const base = { weekStart: '2026-12-14', edition: 'west-end', featuredShowIds: ['cirque-alice-west-end-2026'] };
  const id = 'cirque-alice-west-end-2026';
  assert.equal(pendingInUnsentWeeklyRoundup([{ ...base, featuredShowIds: ['private-jones-off-west-end-2026'] }], id, '2026-12-15'), false);
  assert.equal(pendingInUnsentWeeklyRoundup([{ ...base, sentAt: '2026-12-21 05:00:00+00' }], id, '2026-12-15'), false);
  assert.equal(pendingInUnsentWeeklyRoundup([base], id, '2026-12-22'), false);
  assert.equal(pendingInUnsentWeeklyRoundup([{ ...base, edition: 'broadway' }], id, '2026-12-15'), false);
  assert.equal(pendingInUnsentWeeklyRoundup([base], id, null), false);
});

test('an Off West End draft is discarded once a sent roundup covers it', () => {
  const sent = { weekStart: '2026-12-14', edition: 'west-end', featuredShowIds: ['cirque-alice-west-end-2026'], sentAt: '2026-12-21 05:00:00+00' };
  const sentShows = { 'west-end:cirque-alice-west-end-2026': draft('c2f9') };
  const shows = new Map([['cirque-alice-west-end-2026', we('cirque-alice-west-end-2026', '2026-12-15', { category: 'off-west-end' })]]);
  assert.deepEqual(roundupCoveredDrafts(sentShows, [sent], shows).map((d) => d.draftId), ['c2f9']);
});
