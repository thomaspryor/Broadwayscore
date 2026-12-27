// BRO-9550: critic-page pairs audit-critic-splits.js leaves as 'review' are settled by model vote, never by a person.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const S = require('../../scripts/lib/critic-split-settlement.js');
const { sharedShows } = require('../../scripts/settle-critic-splits.js');

const v = (...verdicts) => verdicts.map((verdict, i) => ({ model: `m${i}`, verdict }));
const pair = (canonical, variant, spellings = [variant]) => ({ key: [canonical, variant].sort().join('|'), canonical: { slug: canonical, name: canonical, count: 10 }, variant: { slug: variant, name: variant, count: 1, spellings } });

test('decide: merge or permanent distinct only when all three answer and agree', () => {
  assert.equal(S.decide(v('same', 'same', 'same')).action, 'merge');
  const two = S.decide(v('same', 'same', null));
  assert.equal(two.action, 'retry', 'two agreeing models are not enough to merge');
  assert.equal(two.counted, false, 'waiting for a full panel does not use up an attempt');
  assert.equal(S.decide(v('same', 'different', 'same')).action, 'retry');
  assert.equal(S.decide(v('different', 'joint', 'different')).action, 'distinct');
  const twoDiff = S.decide(v('different', 'joint', null));
  assert.equal(twoDiff.action, 'retry', 'two answers are not enough for a permanent distinct entry');
  assert.equal(twoDiff.counted, false);
  const unsure = S.decide(v('different', 'unsure', 'different'));
  assert.equal(unsure.action, 'retry', 'unsure keeps the pair retryable');
  assert.equal(unsure.counted, true);
  const one = S.decide(v('same', null, null));
  assert.equal(one.action, 'retry');
  assert.equal(one.counted, false, 'an outage does not count toward the attempt limit');
});

test('parseReply reads only the four verdicts', () => {
  assert.equal(S.parseReply('{"verdict":"Same","why":"typo"}'), 'same');
  assert.equal(S.parseReply('sure: {"verdict":"joint"}'), 'joint');
  assert.equal(S.parseReply('{"verdict":"Unsure"}'), 'unsure');
  assert.equal(S.parseReply('{"verdict":"maybe"}'), null);
  assert.equal(S.parseReply('no json'), null);
});

test('mergeBlock: outlet-named canonical, a list-of-people variant, or two pieces at one outlet on one show', () => {
  assert.match(S.mergeBlock(pair('carole-di-tosti', 'carole-di'), { outletSlugs: new Set(['carole-di-tosti']) }), /outlet name/);
  assert.match(S.mergeBlock(pair('david-fox', 'sara-holdren-and-jesse-david-fox'), { isJointName: () => true }), /list of people/);
  assert.match(S.mergeBlock(pair('a-b', 'b'), { sameOutletShowClash: 1 }), /same outlet/);
  assert.equal(S.mergeBlock(pair('brian-scott-lipton', 'brian-scott')), null);
  assert.match(S.mergeBlock(pair('leslie-katz-bay-city-news', 'leslie-katz'), { outletSlugs: new Set(['bay-city-news']) }), /outlet suffix/);
  assert.equal(S.mergeBlock(pair('jim-compton-hall', 'jim-compton'), { outletSlugs: new Set(['bay-city-news']) }), null);
  assert.match(S.mergeBlock(pair('critic-2', 'critic')), /digit/);
});

test('the registry outlet set the alias-file test uses is what the settler guards with', () => {
  const { buildOutletSlugs } = require('../../scripts/lib/critic-alias-picker.js');
  const { loadOutletRegistry } = require('../../scripts/lib/review-normalization.js');
  const slugs = buildOutletSlugs(loadOutletRegistry());
  const anyOutlet = [...slugs][0];
  assert.ok(anyOutlet, 'registry has outlets');
  assert.match(S.mergeBlock(pair(anyOutlet, `x-${anyOutlet}`), { outletSlugs: new Set(slugs) }), /outlet/);
});

test('aliasLanded: a merge counts only when the alias table really sends the variant to the canonical key', () => {
  const p = pair('brian-scott-lipton', 'brian-scott');
  assert.equal(S.aliasLanded({ 'brian-scott-lipton': ['brian scott'] }, p), true);
  assert.equal(S.aliasLanded({ 'someone-else': ['brian scott'] }, p), false);
  assert.equal(S.aliasLanded({}, p), false);
});

test('state: merged, distinct, blocked and unsettled are final; an uncounted check only stamps the time', () => {
  const at = '2026-12-18T00:00:00Z';
  assert.equal(S.nextState(null, S.decide(v('same', 'same', 'same')), { at }).result, 'merged');
  assert.equal(S.nextState(null, S.decide(v('same', 'same', 'same')), { at, block: 'x' }).result, 'blocked');
  let e = null;
  for (let i = 0; i < S.MAX_ATTEMPTS; i++) e = S.nextState(e, S.decide(v('same', 'different')), { at });
  assert.equal(e.result, 'unsettled');
  const waited = S.nextState({ attempts: 1, result: 'retry', lastAt: '2026-11-01T00:00:00Z' }, S.decide(v('same')), { at });
  assert.equal(waited.attempts, 1);
  assert.equal(waited.lastAt, '2026-11-01T00:00:00Z', 'an uncounted check does not push the 30-day retry out');
  const wait = S.nextState(null, S.decide(v('same', 'same')), { at });
  assert.equal(S.isDue(wait, Date.parse(at) + 86400000), false, 'waiting for a full panel does not re-spend daily');
  assert.equal(S.isDue(wait, Date.parse(at) + S.WAIT_RETRY_DAYS * 86400000), true, 'it retries after a week');
  assert.equal(S.nextState(wait, S.decide(v('different', 'different', 'different')), { at }).waiting, undefined, 'a counted check clears the wait');
  for (const result of ['merged', 'distinct', 'blocked', 'unsettled']) assert.equal(S.isDue({ result, lastAt: at }), false);
  assert.equal(S.isDue({ result: 'retry', lastAt: at }, Date.parse(at) + 29 * 86400000), false);
  assert.equal(S.isDue({ result: 'retry', lastAt: at }, Date.parse(at) + 31 * 86400000), true);
});

test('addDistinctPairs keeps the hand-kept file format and notes, sorted, no duplicates', () => {
  const text = JSON.stringify({ _notes: { 'BRO-1': 'kept' }, pairs: ['b|c', 'a|z'] }, null, 4) + '\n';
  const out = S.addDistinctPairs(text, ['a|b', 'b|c'], { noteKey: 'model-vote-2026-12-18', note: 'Model vote:' });
  const doc = JSON.parse(out);
  assert.deepEqual(doc.pairs, ['a|b', 'a|z', 'b|c']);
  assert.equal(doc._notes['BRO-1'], 'kept');
  assert.match(doc._notes['model-vote-2026-12-18'], /a\|b/);
  assert.match(out, /^\{\n {4}"_notes"/);
  assert.equal(S.addDistinctPairs(text, ['b|c'], { noteKey: 'k', note: 'n' }), text, 'nothing new: unchanged text');
});

test('buildPrompt carries names, outlets and shows, never review text', () => {
  const p = S.buildPrompt({ canonical: { slug: 'a', name: 'Ann Bee', count: 3, spellings: ['Ann Bee'], outletCounts: { Variety: 3 } }, variant: { slug: 'b', name: 'Ann B', count: 1, spellings: ['Ann B'], outletCounts: { Variety: 1 } } },
    { showsA: [{ title: 'Hamlet', year: '2026', outlet: 'Variety' }], shared: [] });
  assert.match(p, /"Ann Bee"/);
  assert.match(p, /Variety \(3\)/);
  assert.match(p, /Hamlet \(2026\) at Variety/);
  assert.match(p, /never reviewed the same show/);
});

test('sharedShows counts a same-outlet, same-show clash only for different urls', () => {
  const a = { shows: [{ showId: 's1', title: 'S1', outlet: 'O', url: 'u1' }, { showId: 's2', title: 'S2', outlet: 'O', url: 'u2' }] };
  const b = { shows: [{ showId: 's1', title: 'S1', outlet: 'O', url: 'u9' }, { showId: 's2', title: 'S2', outlet: 'O', url: 'u2' }] };
  const r = sharedShows(a, b);
  assert.equal(r.shared.length, 2);
  assert.equal(r.clash, 1);
});

test('aliasLanded follows the canonical to its alias home key (where recordAlias writes)', () => {
  const pair = { canonical: { slug: 'ann-bee' }, variant: { slug: 'ann-b' } };
  assert.equal(S.aliasLanded({ 'ann-bee': ['ann bee', 'ann b'] }, pair), true);
  assert.equal(S.aliasLanded({ 'ann-beebe': ['ann beebe', 'ann bee', 'ann b'] }, pair), true, 'canonical is itself an alias of ann-beebe');
  assert.equal(S.aliasLanded({ 'ann-bee': ['ann bee'] }, pair), false);
});

test('lostMerges finds recorded merges whose alias a push conflict dropped', () => {
  const merges = [{ at: 'x', canonical: 'ann-bee', variant: 'ann-b', spellings: ['Ann B'] }, { at: 'x', canonical: 'cy-dee', variant: 'cy-d', spellings: ['Cy D'] }];
  const lost = S.lostMerges(merges, { 'ann-bee': ['ann bee', 'ann b'] });
  assert.deepEqual(lost.map((p) => p.variant.slug), ['cy-d']);
  assert.deepEqual(lost[0].variant.spellings, ['Cy D']);
  assert.equal(lost[0].variant.name, 'cy d');
});

test('mergeBlock: a joint credit is never the canonical either', () => {
  const p = { canonical: { slug: 'ann-bee-and-cy-dee', name: 'Ann Bee and Cy Dee', spellings: ['Ann Bee and Cy Dee'] }, variant: { slug: 'ann-bee', name: 'Ann Bee', spellings: ['Ann Bee'] } };
  assert.match(S.mergeBlock(p, { isJointName: (n) => / and /.test(n) }), /canonical reads as a list of people/);
});

test('sharedShows finds a clash on any page-A review of the show, not only the first', () => {
  const a = { shows: [{ showId: 's1', title: 'S1', outlet: 'A', url: 'u1' }, { showId: 's1', title: 'S1', outlet: 'B', url: 'u2' }] };
  const b = { shows: [{ showId: 's1', title: 'S1', outlet: 'B', url: 'u3' }] };
  const r = sharedShows(a, b);
  assert.equal(r.clash, 1);
  assert.equal(r.shared.length, 1);
});

test('lostMerges never re-adds a merge since listed as distinct (the undo path)', () => {
  const merges = [{ canonical: 'cy-dee', variant: 'cy-d', spellings: ['Cy D'] }];
  assert.equal(S.lostMerges(merges, {}, new Set(['cy-d|cy-dee'])).length, 0);
  assert.equal(S.lostMerges(merges, {}, new Set()).length, 1);
});
