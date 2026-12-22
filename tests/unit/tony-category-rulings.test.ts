/**
 * BRO-9735: Tony Administration Committee category rulings beat shows.json's
 * type/isRevival guess before nominations. Downstate (a Broadway premiere the
 * committee ruled a Best Revival of a Play on 2026-12-10) was listed under Best
 * Play because only the guess was used. These call the real functions
 * (CLAUDE.md rule 15).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { applyCategoryRuling, earlyContenderScore, rankEarlyContenders, groupShowsByTonyShape } from '../../src/lib/tony-season-groups';


test('a committee category ruling overrides the shows.json guess', () => {
  const downstate = { id: 'downstate-2026', type: 'play', isRevival: false };
  const ruled = applyCategoryRuling(downstate, { category: 'revival-play' });
  assert.equal(ruled.isRevival, true);
  assert.equal(ruled.type, 'play');
  assert.deepEqual(groupShowsByTonyShape([ruled]).map(g => g.key), ['revival-play']);
});

test('no ruling (or an uncertain one) leaves the show as the same object', () => {
  const s = { id: 'x', type: 'play', isRevival: false };
  assert.equal(applyCategoryRuling(s, null), s);
  assert.equal(applyCategoryRuling(s, { uncertain: true }), s);
});

test('early contender score averages critic and audience, ranks highest first', () => {
  assert.equal(earlyContenderScore({ compositeScore: 80, audienceCombinedScore: 90 }), 85);
  assert.equal(earlyContenderScore({ compositeScore: null, audienceCombinedScore: 70 }), 70);
  assert.equal(earlyContenderScore({ compositeScore: null, audienceCombinedScore: null }), null);
  const ranked = rankEarlyContenders([
    { title: 'B', compositeScore: 60, audienceCombinedScore: 60 },
    { title: 'A', compositeScore: null, audienceCombinedScore: null },
    { title: 'C', compositeScore: 90, audienceCombinedScore: 80 },
  ]);
  assert.deepEqual(ranked.map(s => s.title), ['C', 'B', 'A']);
});

test('early score ignores an audience score below the full-confidence bar', () => {
  assert.equal(earlyContenderScore({ compositeScore: 70, audienceCombinedScore: 100, audienceFullConfidence: false }), 70);
  assert.equal(earlyContenderScore({ compositeScore: 70, audienceCombinedScore: 90, audienceFullConfidence: true }), 80);
  const ranked = rankEarlyContenders([
    { title: 'A', compositeScore: 70, audienceCombinedScore: 100, audienceFullConfidence: false },
    { title: 'B', compositeScore: 72, audienceCombinedScore: null },
  ]);
  assert.equal(ranked[0].title, 'B');
});
