// BRO-10359: our own text cleanups reopened votes the models had already settled, so the same reviews came back on the
// morning digest (Dec 31 2026: a tag footer removed at 09:29 undid 3-0 votes of Dec 29). Real functions, real write path.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
process.on('exit', require('../../scripts/lib/shows-json-fixture.js').useShowsFixture([]));
const { onlyCut, carryVotesOverCut } = require('../../scripts/lib/vote-binding-carry.js');
const V = require('../../scripts/lib/live-vote-binding.js');
const { approvedFixBinding, approvedFixStillBound } = require('../../scripts/lib/approved-fix-flag.js');
const { safeWriteReview } = require('../../scripts/lib/review-write-guard.js');
const { makeTmpDir } = require('../../scripts/lib/tmpdir-for-tests.js');

const BODY = Array.from({ length: 60 }, (_, i) => `Sentence ${i} says the staging builds slowly and the second act earns its ending.`).join(' ');
const FOOTER = ' Tags Man Friend Tron Traverse Theatre Edinburgh Festival comedy new writing solo show';
const voted = () => {
  const d = { showId: 'fixture-show-2026', outletId: 'smallblog', criticName: 'Pat Critic', url: 'https://smallblog.example/a-review', fullText: BODY + FOOTER };
  d[V.STAMP] = { verdict: 'review', votes: { review: 3 }, boundTo: V.binding(d) };
  d.approvedFixes = [{ field: 'wrongProduction', newValue: false, boundTo: approvedFixBinding(d) }];
  d.siblingRefile = { verdict: 'review', boundTo: `${V.binding(d)}|run-a,run-b` };
  return d;
};
const cleaned = (d, over = {}) => ({ ...JSON.parse(JSON.stringify(d)), fullText: BODY, fullTextTrimmed: { reason: 'tag list footer removed (BRO-10312)', at: '2026-12-31T09:29:14Z' }, ...over });

test('a cleanup carries every verdict that kept the review to the cleaned text', () => {
  const d = voted();
  const next = cleaned(d);
  assert.equal(carryVotesOverCut(d, next), 3);
  assert.equal(next[V.STAMP].boundTo, V.binding(next));
  assert.ok(approvedFixStillBound(next.approvedFixes[0], next));
  assert.equal(next.siblingRefile.boundTo, `${V.binding(next)}|run-a,run-b`);
});

test('a new text, a new url, a section picked out of a page, or an unrecorded change still re-opens the vote', () => {
  const d = voted();
  const other = 'A completely different article about ticket prices, producers and a box office record this week. '.repeat(40);
  for (const [why, next] of [
    ['replaced text', cleaned(d, { fullText: other })],
    ['another url', cleaned(d, { url: 'https://smallblog.example/other' })],
    ['one section of a longer page', cleaned(d, { fullTextTrimmed: { reason: 'theatre-record run-on text cut to own section (BRO-9484)' } })],
    ['no record of a cut', cleaned(d, { fullTextTrimmed: undefined })],
    ['a fifth of it gone', cleaned(d, { fullText: BODY.slice(0, Math.round(BODY.length * 0.78)) })],
  ]) assert.equal(carryVotesOverCut(d, next), 0, why);
  assert.equal(onlyCut('a b c d', 'a c d e'), false, 'a word that was never there');
});

test('a stamp made for older text is not revived', () => {
  const d = voted();
  d[V.STAMP].boundTo = 'smallblog.example/a-review|0000000000000000';
  const next = cleaned(d);
  carryVotesOverCut(d, next);
  assert.notEqual(next[V.STAMP].boundTo, V.binding(next));
});

test('the write path does it, so no cleaner has to remember', (t) => {
  const root = makeTmpDir(t, 'vote-carry-');
  const file = path.join(root, 'fixture-show-2026', 'smallblog--pat-critic.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const d = voted();
  fs.writeFileSync(file, JSON.stringify(d));
  const next = { ...cleaned(d), _allowTextShrink: 'test' };
  const sent = next[V.STAMP].boundTo;
  assert.equal(safeWriteReview(file, next, { force: true }).wrote, true);
  const back = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(back.fullText, BODY);
  assert.equal(back[V.STAMP].boundTo, V.binding(back));
  assert.equal(next[V.STAMP].boundTo, sent, 'the caller\'s record is not changed');
});

test('a verdict that hid the review, or never settled, is asked again: the junk we removed may have caused it', () => {
  for (const stamp of [{ verdict: 'not_review' }, { verdict: 'kept-unscored' }, { verdict: 'kept-hidden' }, { verdict: 'other_production' }, { verdict: 'split' }, { verdict: 'review', failures: 3 }, { failures: 3 }]) {
    const d = voted();
    d[V.STAMP] = { ...stamp, boundTo: V.binding(d) };
    d.approvedFixes = [{ field: 'isNonReview', newValue: true, boundTo: approvedFixBinding(d) }];
    d.siblingRefile = undefined;
    const next = cleaned(d);
    assert.equal(carryVotesOverCut(d, next), 0, JSON.stringify(stamp));
    assert.notEqual(next[V.STAMP].boundTo, V.binding(next));
  }
});
