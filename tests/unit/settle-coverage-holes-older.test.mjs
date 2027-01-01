// BRO-10475: rejected reviews on older shows sat outside the settler's 120-day window, so nothing ever judged them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
// Shows come from a fixture, never the live data/shows.json (BRO-8107 live-data lane).
process.on('exit', require('../../scripts/lib/shows-json-fixture.js').useShowsFixture([]));
const S = require('../../scripts/lib/coverage-hole-settlement.js');
const { pickRows, planFor, restoreBody } = require('../../scripts/settle-coverage-holes.js');

const NOW = Date.parse('2027-01-01T00:00:00Z');
const body = 'The cast is superb and the staging sings. '.repeat(20);
const votes = (...v) => S.tallyVotes(v.map((verdict) => ({ verdict })));
const rejected = (extra = {}) => ({ url: 'https://a.com/two-shows/', isNonReview: true, rejectionReason: 'not_a_review', fullText: body, ...extra });
const row = (blockedBy) => ({ cls: 'B', blockedBy });

test('older shows are picked after every current row, newest opening first, so --limit fills with current shows', () => {
  const opened = { now1: '2026-12-01', old2008: '2008-03-01', old2019: '2019-05-01' };
  const older = { isCurrent: (id) => id === 'now1', openedMs: (id) => Date.parse(opened[id]) };
  const out = { recentShows: [], F: [], G: [], B: [
    { show: 'old2008', file: 'old2008/a.json' }, { show: 'old2019', file: 'old2019/b.json' },
    { show: 'old2019', file: 'old2019/failed.json', settlerFailures: 1 }, { show: 'now1', file: 'now1/failed.json', settlerFailures: 2 }, { show: 'now1', file: 'now1/c.json' },
  ] };
  assert.deepEqual(pickRows(out, older).map((r) => r.file), ['now1/c.json', 'now1/failed.json', 'old2019/b.json', 'old2008/a.json', 'old2019/failed.json']);
});

test('a two-show column flagged wrongShow is released with its rejection, on a unanimous vote only', () => {
  const d = rejected({ wrongShow: true });
  assert.equal(S.planRow(row('wrongShow'), d, { now: NOW }).needsVote, true);
  const plan = S.planRow(row('wrongShow'), d, { tally: votes('review', 'review', 'review'), now: NOW });
  const next = S.applyPlan(structuredClone(d), plan, NOW);
  assert.equal(next.wrongShow, false);
  assert.equal(next.wrongShowManualClear, true);
  assert.equal(next.isNonReview, false);
  assert.deepEqual(next.approvedFixes.map((f) => [f.field, f.newValue]), [['isNonReview', false], ['wrongShow', false]]);
  const twoOfThree = S.planRow(row('wrongShow'), d, { tally: votes('review', 'review', 'other_production'), now: NOW });
  assert.equal(twoOfThree.action, 'split-kept-excluded');
  assert.equal(twoOfThree.edits, undefined);
  // The rejection alone still needs only two of three.
  assert.equal(S.planRow(row('nonReview'), rejected(), { tally: votes('review', 'review', 'not_review'), now: NOW }).action, 'restore-review');
});

test('an approved wrong-production verdict about this text is never put to the vote', () => {
  const d = rejected({ wrongProduction: true });
  d.approvedFixes = [{ fixId: 'x', field: 'wrongProduction', newValue: true, at: '2026-12-01T00:00:00Z', boundTo: require('../../scripts/lib/approved-fix-flag.js').approvedFixBinding(d) }];
  assert.equal(S.planRow(row('wrongProduction'), d, { now: NOW }).action, 'kept-other-rule');
});

test('a body set aside is what the models read, and a release puts it back', () => {
  const d = rejected({ fullText: null, wrongFullText: body, incompleteReason: 'partial_text' });
  assert.ok(S.buildDisputePrompt({ title: 'X' }, d).includes('The cast is superb'));
  const next = S.applyPlan(structuredClone(d), S.planRow(row('nonReview'), d, { tally: votes('review', 'review'), now: NOW }), NOW, { restoreBody });
  assert.equal(next.fullText, body);
  assert.ok(require('../../scripts/lib/approved-fix-flag.js').approvedFixStillBound(next.approvedFixes[0], next), 'bound to the restored body');
});

test('no text to read, or a body from another page: no vote, nothing released', () => {
  for (const extra of [{}, { wrongFullText: body, incompleteReason: 'url_content_mismatch' }, { wrongFullText: body, contentMismatchNote: 'x' }]) {
    const plan = S.planRow(row('nonReview'), rejected({ fullText: null, ...extra }), { now: NOW });
    assert.equal(plan.action, 'no-text-kept-excluded');
    assert.equal(plan.edits, undefined);
  }
});

test('a unanimous release also clears the verifier\'s wrong-article verdict, a 2-of-3 one does not', () => {
  const d = rejected({ contentVerification: { wrongArticle: true } });
  const edits = (...v) => S.planRow(row('nonReview'), d, { tally: votes(...v), now: NOW }).edits;
  assert.equal(edits('review', 'review', 'review').wrongArticleManualClear, true);
  assert.equal(edits('review', 'review', 'not_review').wrongArticleManualClear, undefined);
  assert.equal(S.planRow(row('nonReview'), rejected(), { tally: votes('review', 'review'), now: NOW }).edits.wrongArticleManualClear, undefined);
});

test('a wrong-show or wrong-production flag a person or another vote settled is never put to this vote', () => {
  const settled = [
    { humanReviewedWrongProduction: true },
    { wrongProductionProvenance: 'manual' },
    { wrongProductionReason: 'manual: Pasadena staging' },
  ];
  const flagged = (extra) => rejected({ wrongProduction: true, ...extra });
  const lwp = require('../../scripts/lib/live-wrong-production-settlement.js');
  settled.push({ [lwp.STAMP]: { verdict: 'other_production', boundTo: lwp.binding(flagged()), at: new Date(NOW).toISOString() } });
  for (const extra of settled) assert.equal(planFor(row('wrongProduction'), flagged(extra), { now: NOW }).action, 'kept-other-rule', JSON.stringify(extra));
});

test('a page flagged both wrong show and wrong production is released with both, never half', () => {
  const d = rejected({ wrongShow: true, wrongProduction: true });
  const next = S.applyPlan(structuredClone(d), S.planRow(row('wrongProduction'), d, { tally: votes('review', 'review', 'review'), now: NOW }), NOW);
  assert.deepEqual([next.wrongShow, next.wrongProduction, next.wrongShowManualClear, next.wrongProductionManualClear], [false, false, true, true]);
  assert.equal(next.approvedFixes.length, 3);
});

test('a verdict on a parked body ends when another body is parked', () => {
  const d = rejected({ fullText: null, wrongFullText: body });
  const kept = S.applyPlan(structuredClone(d), S.planRow(row('nonReview'), d, { tally: votes('not_review', 'not_review'), now: NOW }), NOW);
  assert.ok(S.liveSettlement(kept, 'B', NOW));
  assert.equal(S.liveSettlement({ ...kept, wrongFullText: `${body} A longer copy.` }, 'B', NOW), null);
  assert.notEqual(S.binding(d), S.binding({ ...d, wrongFullText: `${body} A longer copy.` }), 'the changed-during-the-vote check sees it too');
  const none = rejected({ fullText: null });
  const empty = S.applyPlan(structuredClone(none), S.planRow(row('nonReview'), none, { now: NOW }), NOW);
  assert.equal(S.liveSettlement({ ...empty, wrongFullText: body }, 'B', NOW), null, 'text arriving re-opens a no-text verdict');
});

test('a rejection with no flag beside it still respects a held-out verdict on the same text', () => {
  const H = require('../../scripts/lib/held-out-settlement.js');
  const d = rejected({ contentVerification: { wrongArticle: true } });
  const stamp = (verdict) => ({ [H.STAMP]: { H: { verdict, boundTo: H.binding(d), at: new Date(NOW).toISOString() } } });
  for (const extra of [stamp('not_review'), stamp('other_production'), { heldOutFlagStands: true }]) {
    assert.equal(planFor(row('nonReview'), { ...d, ...extra }, { now: NOW }).action, 'kept-other-rule', JSON.stringify(extra));
  }
  assert.equal(planFor(row('nonReview'), { ...d, ...stamp('review') }, { now: NOW }).needsVote, true);
});
