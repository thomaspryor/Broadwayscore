// BRO-10503: on Jan 1 2027 a 3-0 model vote put a New York Times cast-change piece back on August: Osage County, although
// a fix made by hand had hidden that exact text with a written reason. A vote signs its edit as a new approval, so the
// write guard had nothing to keep. Five settlers do that; none may overturn a hand-made fix for the same text.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
process.on('exit', require('../../scripts/lib/shows-json-fixture.js').useShowsFixture([]));
const heldOut = require('../../scripts/lib/held-out-settlement.js');
const holes = require('../../scripts/lib/coverage-hole-settlement.js');
const live = require('../../scripts/lib/live-wrong-production-settlement.js');
const unnamed = require('../../scripts/lib/unnamed-show-settlement.js');
const rating = require('../../scripts/lib/rating-vote-settlement.js');
const sibling = require('../../scripts/lib/hidden-sibling-refile.js');
const { approvedFixBinding } = require('../../scripts/lib/approved-fix-flag.js');
const { explainExclusion } = require('../../scripts/lib/review-guards.js');

const show = { id: 'test-show-2025', title: 'Test Show', openingDate: '2025-03-01', status: 'open', category: 'broadway', venue: 'Imperial Theatre' };
const FP = '/tmp/held-out-settler/test-show-2025/nytimes--jane-critic.json';
const base = (extra = {}) => ({
  showId: show.id, outletId: 'nytimes', outlet: 'The New York Times', criticName: 'Jane Critic',
  url: 'https://www.nytimes.com/2025/03/02/theater/test-show-review.html', publishDate: '2025-03-02',
  fullText: 'Test Show at the Imperial Theatre is a triumph. '.repeat(60), contentTier: 'complete', llmScore: { score: 80 }, ...extra,
});
/** `d` with a fix on record for `field`, made for this text: by hand, or by a vote when `by` is given. */
const fixed = (d, field, newValue, by) => ({
  ...d, [field]: newValue, approvedFixes: [{ fixId: 'f1', field, newValue, at: '2026-10-18T02:32:53Z', ...(by ? { by } : {}), boundTo: approvedFixBinding(d) }],
});
const all = (verdict) => ({ outcome: 'decided', verdict, counts: { [verdict]: 3 }, answered: 3 });
const settle = (d, votes) => heldOut.settleRecord({ cls: 'H' }, d, {
  show, filePath: FP, explain: explainExclusion, prompt: () => 'p', voterCount: 3,
  castVote: async () => { votes.n += 1; return ['a', 'b', 'c'].map((model) => ({ model, verdict: 'review' })); },
});

test('the held-out vote does not release a review a hand-made fix hid for this text, and no vote is paid for', async () => {
  const votes = { n: 0 };
  const hidden = fixed(base(), 'wrongProduction', true);
  const r = await settle(hidden, votes);
  assert.equal(r.action, 'kept-approved');
  assert.equal(r.next.wrongProduction, true);
  assert.equal(explainExclusion(r.next, show, FP), 'wrongProduction');
  assert.equal(votes.n, 0);
  assert.ok(heldOut.liveSettlement(r.next, 'H'), 'settled: the queue stops listing it');
});

test('a hold raised by a rule, by an earlier vote, or by a fix about another text is still the vote\'s to lift', async () => {
  const other = fixed(base({ fullText: 'A different article. '.repeat(80) }), 'wrongProduction', true).approvedFixes;
  for (const d of [base({ wrongProduction: true }), fixed(base(), 'wrongProduction', true, 'live-wrong-production-settler'), base({ wrongProduction: true, approvedFixes: other })]) {
    const r = await settle(d, { n: 0 });
    assert.match(r.action, /^release wrongProduction/);
    assert.equal(r.next.wrongProduction, false);
  }
});

test('a new article at the same review opens the question again, clear marker and all', async () => {
  const d = fixed(base(), 'wrongProduction', true);
  d.approvedFixes.push({ fixId: 'f1', field: 'wrongProductionManualClear', newValue: false, at: '2026-10-18T02:32:54Z' }); // plans do not bind markers
  assert.equal((await settle(d, { n: 0 })).action, 'kept-approved');
  const r = await settle({ ...d, fullText: 'Test Show, seen again at the Imperial, is a joy. '.repeat(60) }, { n: 0 });
  assert.match(r.action, /^release wrongProduction/);
});

test('moving a review to its own run keeps a rejection a hand-made fix set', () => {
  const rules = (d) => (d.wrongProduction ? 'wrongProduction' : d.rejectionReason ? 'rejectionReason' : null);
  const moved = base({ wrongProduction: true, rejectionReason: 'not_a_review' });
  assert.equal(sibling.clearForTarget(moved, rules, { a: 3 }).held, null);
  const byHand = { ...fixed(base(), 'rejectionReason', 'not_a_review'), wrongProduction: true };
  assert.equal(sibling.clearForTarget(byHand, rules, { a: 3 }).held, 'rejectionReason');
});

test('a second rule held by a hand-made fix stops the release there', async () => {
  const d = fixed(base({ wrongProduction: true }), 'isNonReview', true);
  const r = await settle(d, { n: 0 });
  assert.equal(r.next.isNonReview, true);
  assert.ok(explainExclusion(r.next, show, FP), 'still off the site');
});

test('the other way round: a vote does not hide a review a hand-made fix put back', () => {
  const back = fixed(base(), 'isNonReview', false);
  const c = holes.planRow({ cls: 'C' }, back, { tally: all('not_review') });
  assert.equal(c.action, 'kept-approved');
  assert.equal(c.edits, undefined);
  assert.equal(holes.planRow({ cls: 'C' }, base(), { tally: all('not_review') }).edits.isNonReview, true, 'no fix on record: the vote decides');

  const teaser = { cls: 'G', twin: 'x.json' };
  assert.equal(holes.planRow(teaser, back).edits, undefined, 'the teaser rule asks too');
  assert.equal(holes.planRow(teaser, base()).edits.isNonReview, true);

  const here = fixed(base(), 'wrongProduction', false);
  const l = live.planRow(here, { tally: all('other_production') });
  assert.equal(l.action, 'kept-approved');
  assert.equal(l.edits, undefined);
  assert.equal(live.planRow(base(), { tally: all('other_production') }).edits.wrongProduction, true);

  assert.equal(unnamed.planRow(here, { tally: all('other_production') }).edits, undefined);
  assert.equal(unnamed.planRow(base(), { tally: all('other_production') }).edits.wrongProduction, true);
});

test('the coverage vote does not release a "not a review" a hand-made fix set', () => {
  const row = { cls: 'B', blockedBy: 'nonReview' };
  const d = { ...fixed(base(), 'isNonReview', true), rejectionReason: 'not_a_review' };
  assert.equal(holes.planRow(row, d, { tally: all('review') }).edits, undefined);
  const byRule = { ...base({ isNonReview: true }), rejectionReason: 'not_a_review' };
  assert.equal(holes.planRow(row, byRule, { tally: all('review') }).edits.isNonReview, false);
});

test('the live-review vote is not paid for when a hand-made fix settled it, and the row stays settled', async () => {
  const votes = { n: 0 };
  const opts = { show, filePath: FP, explain: explainExclusion, prompt: () => 'p', voterCount: 3, castVote: async () => { votes.n += 1; return []; } };
  const r = await live.settleRecord(fixed(base(), 'wrongProduction', false), opts);
  assert.equal(r.action, 'kept-approved');
  assert.equal(votes.n, 0);
  assert.ok(live.liveSettlement(r.next), 'not listed again next run');
  // A mixed vote that would have placed the flag must not leave a stamp that owes a second round.
  const mixed = { outcome: 'decided', verdict: 'other_production', counts: { other_production: 2, not_review: 1 }, answered: 3 };
  const p = live.planRow(fixed(base(), 'wrongProduction', false), { tally: mixed, doubted: true });
  assert.ok(live.liveSettlement({ ...base(), [live.STAMP]: p.stamp }), 'settled');
});

test('a rating a hand-made fix set is not changed by the rating vote', () => {
  const text = `${'The show runs long. '.repeat(40)} Rating: 2/5`;
  const votes = ['a', 'b', 'c'].map((model) => ({ model, verdict: { rating: '2/5', quote: 'Rating: 2/5' } }));
  assert.equal(rating.decide(base({ fullText: text, originalScore: '4/5' }), votes).result, 'corrected');
  assert.equal(rating.decide(fixed(base({ fullText: text }), 'originalScore', '4/5'), votes).result, 'kept');
  // A correction moves every field holding the old rating, so an approval on the second one counts as well.
  assert.equal(rating.decide(fixed(base({ fullText: text, starRating: '4/5' }), 'originalScore', '4/5'), votes).result, 'kept');
});

test('every script that signs its own approval asks what was approved before', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../scripts');
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory()
    ? (e.name === 'node_modules' ? [] : walk(path.join(dir, e.name))) : /\.(js|mjs|ts)$/.test(e.name) && !/test/i.test(e.name) ? [path.join(dir, e.name)] : []));
  const signs = walk(root).filter((f) => /\.approvedFixes(\s*=\s*\[|\.push\()|\bapprovedFix:\s*\{/.test(fs.readFileSync(f, 'utf8')))
    .map((f) => path.relative(root, f)).sort();
  // The one script that applies hand-made fixes; its order is the newest approval by definition.
  const APPLIES_FIXES = ['lib/review-field-edit.js'];
  assert.ok(signs.length >= 6, `the scan finds the settlers (found ${signs.join(', ')})`);
  const silent = signs.filter((f) => !APPLIES_FIXES.includes(f) && !/\bvoteMay(?:Edit|Flag)\(/.test(fs.readFileSync(path.join(root, f), 'utf8')));
  assert.deepEqual(silent, [], 'Call voteMayEdit(record, edits) from approved-fix-writer-guards.js before writing the edits');
});
