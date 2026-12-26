// BRO-9550: transfer pairs are settled by the director rule or a model vote, never by a person.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const V = require('../../scripts/lib/transfer-vote.js');
const { byDirector, recheckQuestions, backtestCases, openQuestions } = require('../../scripts/settle-transfers.js');
const { detectTransferPairs, detectLondonTransferPairs } = require('../../scripts/lib/transfer-detection.js');

const dir = (...names) => names.map((name) => ({ role: 'Director', name }));
const today = new Date('2026-12-18T12:00:00Z');

test('director rule: a shared director is the same staging, disjoint directors are two, a missing one decides nothing', () => {
  assert.equal(V.directorRule({ creativeTeam: dir('Robert Icke') }, { creativeTeam: dir('Robert Ické') }), 'same');
  assert.equal(V.directorRule({ creativeTeam: dir('Robert Icke') }, { creativeTeam: dir('Matthew Warchus') }), 'different');
  assert.equal(V.directorRule({ creativeTeam: dir('Robert Icke') }, { creativeTeam: [{ role: 'Playwright', name: 'Sophocles' }] }), null);
  assert.equal(V.directorRule({}, { creativeTeam: dir('Matthew Warchus') }), null);
});

test('byDirector: one candidate sharing a director wins; candidates with other directors are ruled out', () => {
  const s = { id: 's', creativeTeam: dir('Ian Rickson') };
  const a = { id: 'a', creativeTeam: dir('Ian Rickson') };
  const b = { id: 'b', creativeTeam: dir('Someone Else') };
  const c = { id: 'c' };
  assert.deepEqual(byDirector(s, [a, b]), { pick: 'a', rest: [] });
  assert.deepEqual(byDirector(s, [b]), { pick: 'none', rest: [] });
  assert.deepEqual(byDirector(s, [b, c]), { pick: null, rest: [c] });
});

test('facts never carry link fields; hideDirector drops the director only', () => {
  const show = { id: 'x', title: 'X', creativeTeam: [...dir('Jo Bloggs'), { role: 'Playwright', name: 'P Wright' }], priorRuns: [{ id: 'y' }], distinctFrom: ['z'], transferOf: 'q', transferredTo: 'r' };
  const f = V.factsOf(show);
  assert.ok(!JSON.stringify(f).match(/"y"|"z"|"q"|"r"/));
  assert.deepEqual(f.creative, ['Director: Jo Bloggs', 'Playwright: P Wright']);
  assert.deepEqual(V.factsOf(show, { hideDirector: true }).creative, ['Playwright: P Wright']);
});

test('parseAnswer: the last JSON object with a pick; explicit null is unsure; an id not offered is unreadable', () => {
  assert.equal(V.parseAnswer('{"pick":"a"} then {"pick":"none","why":"x"}', ['a']), 'none');
  assert.equal(V.parseAnswer('{"pick": null, "why": "cannot tell"}', ['a']), 'unsure');
  assert.equal(V.parseAnswer('{"pick":"b"}', ['a']), null);
  assert.equal(V.parseAnswer('no json', ['a']), null);
});

test('quorum: two or more readable answers, all identical', () => {
  assert.deepEqual(V.settle([{ verdict: 'a' }, { verdict: 'a' }, { verdict: null }]), { outcome: 'decided', verdict: 'a' });
  assert.equal(V.settle([{ verdict: 'a' }, { verdict: 'unsure' }]).outcome, 'split');
  assert.equal(V.settle([{ verdict: 'a' }, { verdict: null }]).outcome, 'no-quorum');
});

test('re-ask rule: a lost write is asked again, a second split never, splits wait 30 days and no-quorum a day', () => {
  const now = Date.parse('2026-12-18T00:00:00Z');
  const ago = (d) => new Date(now - d * 86400000).toISOString();
  assert.equal(V.shouldVote(undefined, now), true);
  assert.equal(V.shouldVote({ outcome: 'decided', at: ago(0) }, now), false, 'a lost write waits a day');
  assert.equal(V.shouldVote({ outcome: 'decided', at: ago(2) }, now), true);
  assert.equal(V.shouldVote({ outcome: 'split-final', at: ago(400) }, now), false);
  assert.equal(V.shouldVote({ outcome: 'split', at: ago(10) }, now), false);
  assert.equal(V.shouldVote({ outcome: 'split', at: ago(31) }, now), true);
  assert.equal(V.shouldVote({ outcome: 'held', at: ago(10) }, now), false);
  assert.equal(V.shouldVote({ outcome: 'no-quorum', at: ago(2) }, now), true);
});

test('London "same" writes a priorRuns entry that carries no reviews and names its source; "none" writes bare ids', () => {
  const earlier = { id: 'e', venue: 'Bridge', openingDate: '2025-01-01', closingDate: '2025-03-01', previewsStartDate: '2024-12-20' };
  const later = { id: 'l' };
  assert.match(V.applyLondon(later, 'e', [earlier], { via: 'model vote', today }), /priorRuns \+e/);
  assert.equal(later.priorRuns[0].inheritReviews, false);
  assert.equal(later.priorRuns[0].id, 'e');
  assert.ok(V.writtenByVote(later.priorRuns[0]) && V.votedByModel(later.priorRuns[0]));
  assert.equal(V.applyLondon(later, 'e', [earlier], { via: 'model vote', today }), '', 'deduped');
  const other = { id: 'o' };
  V.applyLondon(other, 'none', [earlier], { via: 'director rule', today });
  assert.deepEqual(other.distinctFrom, ['e'], 'distinctFrom is string[] (src/types/show.ts)');
  // The detector honours both writes.
  const rows = [
    { id: 'e', title: 'Pride', category: 'west-end', venue: 'Bridge Theatre', openingDate: '2025-01-01', closingDate: '2025-03-01' },
    { id: 'l', title: 'Pride', category: 'west-end', venue: 'Noel Coward Theatre', openingDate: '2025-04-01' },
  ];
  assert.equal(detectLondonTransferPairs(rows).length, 1);
  V.applyLondon(rows[1], 'none', [rows[0]], { via: 'model vote', today });
  assert.equal(detectLondonTransferPairs(rows).length, 0);
});

test('regional link keeps transferOf single-valued and reciprocal; "none" stops the detector offering the row', () => {
  const r = { id: 'r', title: 'Show', category: 'regional', openingDate: '2023-01-01' };
  const b = { id: 'b', title: 'Show', category: 'broadway', openingDate: '2024-01-01' };
  const b2 = { id: 'b2', title: 'Show', category: 'broadway', openingDate: '2025-01-01', transferOf: 'other' };
  const shows = [r, b, b2];
  assert.match(V.applyRegional(r, 'b2', [b2], shows).why, /already transferOf/);
  assert.match(V.applyRegional(r, 'b', [b], shows).changed, /transferredTo b/);
  assert.equal(b.transferOf, 'r');
  const r2 = { id: 'r2', title: 'Show', category: 'regional', openingDate: '2023-06-01' };
  assert.match(V.applyRegional(r2, 'b', [b], [...shows, r2]).why, /already transferOf r/);
  const r3 = { id: 'r3', title: 'Other', category: 'regional', openingDate: '2023-01-01' };
  const b3 = { id: 'b3', title: 'Other', category: 'broadway', openingDate: '2024-01-01' };
  assert.equal(detectTransferPairs([r3, b3]).length, 1);
  V.applyRegional(r3, 'none', [b3], [r3, b3]);
  assert.deepEqual(r3.distinctFrom, ['b3']);
  assert.equal(detectTransferPairs([r3, b3]).length, 0);
});

test('a title match alone links nothing: every regional pair is a settler question', () => {
  const rows = [
    { id: 'othello-rsc-regional-2024', title: 'Othello', category: 'regional', openingDate: '2024-03-01' },
    { id: 'othello-2025', title: 'Othello', category: 'broadway', openingDate: '2025-03-01' },
  ];
  assert.deepEqual(openQuestions(rows), [{ kind: 'regional', subjectId: 'othello-rsc-regional-2024', candidateIds: ['othello-2025'] }]);
});

test('recheck: disjoint directors unlink without a vote; a lost unlink is replayed; a kept link is not asked again', () => {
  const r = { id: 'r', category: 'regional', transferredTo: 'b', creativeTeam: dir('Ann Smith') };
  const b = { id: 'b', category: 'broadway', transferOf: 'r', creativeTeam: dir('Bob Jones') };
  const now = Date.parse('2026-12-18T00:00:00Z');
  assert.deepEqual(recheckQuestions([r, b], {}, now)[0].settled, { answer: 'none', via: 'director rule' });
  const r2 = { id: 'r2', category: 'regional', transferredTo: 'b2' };
  const b2 = { id: 'b2', category: 'broadway', transferOf: 'r2' };
  assert.deepEqual(recheckQuestions([r2, b2], { 'recheck:r2>b2': { outcome: 'decided', answer: 'none', via: 'model vote', at: '2026-12-01' } }, now)[0].settled, { answer: 'none', via: 'model vote' });
  assert.equal(recheckQuestions([r2, b2], { 'recheck:r2>b2': { outcome: 'decided', answer: 'same', at: '2026-12-01' } }, now).length, 0);
});

test('a London earlier run with no start date gets no priorRuns entry', () => {
  const later = { id: 'l' };
  assert.equal(V.applyLondon(later, 'e', [{ id: 'e', venue: 'X' }], { via: 'model vote', today }), '');
  assert.equal(later.priorRuns, undefined);
  V.applyLondon(later, 'e', [{ id: 'e', previewsStartDate: '2025-01-01' }], { via: 'model vote', today });
  assert.equal(later.priorRuns[0].openingDate, '2025-01-01');
  assert.equal('venue' in later.priorRuns[0], false);
});

test('recheck: unlinks only a reciprocal pair; skips links a director confirms or a vote settled', () => {
  const r = { id: 'r', category: 'regional', transferredTo: 'b' };
  const b = { id: 'b', category: 'broadway', transferOf: 'r' };
  const now = Date.parse('2026-12-18T00:00:00Z');
  assert.equal(recheckQuestions([r, b], {}, now).length, 1);
  assert.equal(recheckQuestions([r, b], { 'recheck:r>b': { outcome: 'decided', at: '2026-12-01' } }, now).length, 0);
  assert.equal(recheckQuestions([r, b], { 'recheck:r>b': { outcome: 'split-final', at: '2026-01-01' } }, now).length, 0);
  const same = [{ ...r, creativeTeam: dir('Des McAnuff') }, { ...b, creativeTeam: dir('Des McAnuff') }];
  assert.equal(recheckQuestions(same, {}, now).length, 0);
  assert.equal(V.unlinkRegional(r, { id: 'b', transferOf: 'someone-else' }), '');
  assert.match(V.unlinkRegional(r, b), /unlinked/);
  assert.equal(r.transferredTo, undefined);
  assert.equal(b.transferOf, undefined);
  assert.deepEqual(r.distinctFrom, ['b']);
});

test('backtest labels: title-only regional links and opted-out London runs are not labels; model-vote links never are', () => {
  const shows = [
    { id: 'reg', title: 'A', category: 'regional', openingDate: '2023-01-01', transferredTo: 'bw' },
    { id: 'bw', title: 'A', category: 'broadway', openingDate: '2024-01-01', transferOf: 'reg' },
    { id: 'reg2', title: 'B', category: 'regional', openingDate: '2023-01-01', transferredTo: 'bw2', creativeTeam: dir('Jo Bloggs') },
    { id: 'bw2', title: 'B', category: 'broadway', openingDate: '2024-01-01', transferOf: 'reg2', creativeTeam: dir('Jo Bloggs') },
    { id: 'le', title: 'C', category: 'west-end', openingDate: '2024-01-01' },
    { id: 'll', title: 'C', category: 'west-end', openingDate: '2024-06-01', priorRuns: [{ id: 'le', inheritReviews: false, openingDate: '2024-01-01' }] },
    { id: 'me', title: 'D', category: 'west-end', openingDate: '2024-01-01' },
    { id: 'ml', title: 'D', category: 'west-end', openingDate: '2024-06-01', priorRuns: [V.priorRunEntry({ id: 'me', openingDate: '2024-01-01' }, { via: 'model vote', today })] },
    { id: 'de', title: 'E', category: 'west-end', openingDate: '2024-01-01' },
    { id: 'dl', title: 'E', category: 'west-end', openingDate: '2024-06-01', priorRuns: [V.priorRunEntry({ id: 'de', openingDate: '2024-01-01' }, { via: 'director rule', today })] },
  ];
  const keys = backtestCases(shows, {}).map((c) => `${c.key}:${c.truth}`);
  assert.deepEqual(keys.sort(), ['dl|de:de', 'reg2|bw2:bw2']);
});

test('backtest gate: version, completeness, size, different-production cases, no harm, few misses', () => {
  const ok = { promptVersion: V.promptVersion(), agree: 8, harmful: 0, missed: 0, negatives: 4 };
  assert.equal(V.backtestAllowsWrites(ok).ok, true);
  assert.equal(V.backtestAllowsWrites({ ...ok, promptVersion: 'old' }).ok, false);
  assert.equal(V.backtestAllowsWrites({ ...ok, partial: true }).ok, false);
  assert.equal(V.backtestAllowsWrites({ ...ok, agree: 7 }).ok, false);
  assert.equal(V.backtestAllowsWrites({ ...ok, negatives: 3 }).ok, false);
  assert.equal(V.backtestAllowsWrites({ ...ok, harmful: 1 }).ok, false);
  assert.equal(V.backtestAllowsWrites({ ...ok, agree: 9, missed: 1 }).ok, true);
  assert.equal(V.backtestAllowsWrites({ ...ok, agree: 8, missed: 2 }).ok, false);
});

test('backtest labels: a distinctFrom London pair with an undated row is skipped, a dated one is ordered later-first', () => {
  const shows = [
    { id: 'old', title: 'F', category: 'west-end', openingDate: '1998-01-01' },
    { id: 'nodate', title: 'F', category: 'west-end', distinctFrom: ['old'] },
    { id: 'g1', title: 'G', category: 'west-end', openingDate: '1999-01-01' },
    { id: 'g2', title: 'G', category: 'west-end', openingDate: '2024-01-01', distinctFrom: ['g1'] },
  ];
  const keys = backtestCases(shows, {}).map((c) => `${c.key}:${c.truth}`);
  assert.deepEqual(keys, ['g2|g1:none']);
});
