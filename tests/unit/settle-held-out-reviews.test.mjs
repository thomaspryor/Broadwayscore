// BRO-9281: the held-out settler (scripts/lib/held-out-settlement.js + scripts/settle-held-out-reviews.js) replaced the
// two "Read each text" worker steps (cross-show URL flags, the held-out queue) with a model vote. These tests pin:
// every queue rule has a release that the REAL explainExclusion honours, release needs every model to agree, a split or
// failure keeps today's site, a release that changes nothing is never written, and the audits stop listing settled rows.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
process.on('exit', require('../../scripts/lib/shows-json-fixture.js').useShowsFixture([]));

const S = require('../../scripts/lib/held-out-settlement.js');
const { explainExclusion } = require('../../scripts/lib/review-guards.js');
const { QUEUE_RULES, queueCandidate } = require('../../scripts/lib/held-out-queue.js');
const { settleRecord } = S;

const NOW = Date.parse('2026-12-13T12:00:00Z');
const show = { id: 'test-show-2025', title: 'Test Show', openingDate: '2025-03-01', status: 'open', category: 'broadway', venue: 'Imperial Theatre' };
const FP = '/tmp/held-out-settler/test-show-2025/nytimes--jane-critic.json';
const base = () => ({
  showId: 'test-show-2025', outletId: 'nytimes', outlet: 'The New York Times', criticName: 'Jane Critic',
  url: 'https://www.nytimes.com/2025/03/02/theater/test-show-review.html', publishDate: '2025-03-02',
  fullText: 'Test Show at the Imperial Theatre is a triumph. '.repeat(60), contentTier: 'complete', llmScore: { score: 80 },
});
// One record per queue rule, each held by exactly that rule today.
const HELD = {
  wrongProduction: { wrongProduction: true, wrongProductionReason: 'auto: other production' },
  wrongShow: { wrongShow: true, wrongShowReason: 'auto', url: 'https://www.nytimes.com/2025/03/02/theater/other-thing.html', publishDate: '2023-01-01' },
  cvWrongArticleHighConfidence: { contentVerification: { wrongArticle: true, confidence: 'high', articleType: 'news' } },
  nonReview: { isNonReview: true, isNonReviewReason: 'auto (not a review): news' },
  rejectionReason: { rejectionReason: 'not_a_review', rejectedAt: '2025-04-01', rejectedBy: ['a', 'b'], rejectionReasoning: 'x' },
};
const held = (rule) => ({ ...base(), ...HELD[rule] });
const unanimous = (n = 3) => ({ outcome: 'decided', verdict: 'review', counts: { review: n }, answered: n });

test('fixture: the base record is included and each held record is held by its own rule', () => {
  assert.equal(explainExclusion(base(), show, FP), null);
  for (const rule of Object.keys(HELD)) assert.equal(explainExclusion(held(rule), show, FP), rule, rule);
});

test('class guard: every queue rule has a release, and the real explainExclusion stops holding the file after it', () => {
  for (const rule of QUEUE_RULES) {
    const d = held(rule);
    const edits = S.releaseEdits(rule, d);
    assert.ok(edits, `no release edits for queue rule ${rule}`);
    assert.equal(explainExclusion({ ...d, ...edits }, show, FP), null, `${rule} still holds after its release`);
  }
});

test('rejectionReason: wrong_production and wrong_show lift with their own markers; other rejection reasons are not the vote\'s', () => {
  for (const reason of ['wrong_production', 'wrong_show']) {
    const d = { ...base(), rejectionReason: reason, rejectedAt: '2025-04-01', rejectionReasoning: 'x' };
    assert.equal(explainExclusion(d, show, FP), 'rejectionReason');
    assert.equal(explainExclusion({ ...d, ...S.releaseEdits('rejectionReason', d) }, show, FP), null, reason);
  }
  assert.equal(S.releaseEdits('rejectionReason', { rejectionReason: 'garbage_text' }), null);
  const plan = S.planRow({ cls: 'H', rule: 'rejectionReason' }, { ...base(), rejectionReason: 'garbage_text' }, { now: NOW });
  assert.equal(plan.action, 'kept-other-rule');
  assert.equal(S.releaseEdits('duplicateOf', base()), null);
});

test('planRow: release needs every answering model to say review; anything less keeps the file held', () => {
  const d = held('nonReview');
  assert.equal(S.planRow({ cls: 'H', rule: 'nonReview' }, d, { now: NOW }).action, 'vote');
  assert.equal(S.planRow({ cls: 'H', rule: 'nonReview' }, d, { tally: unanimous(3), now: NOW }).action, 'release');
  assert.equal(S.planRow({ cls: 'H', rule: 'nonReview' }, d, { tally: unanimous(2), now: NOW }).action, 'release');
  // 2 of 3 is a decided "review" for the coverage-holes vote, but not enough to release a held review.
  const twoOfThree = S.tallyVotes([{ verdict: 'review' }, { verdict: 'review' }, { verdict: 'not_review' }]);
  assert.equal(twoOfThree.outcome, 'decided');
  // First round: 2-1 goes to a second round, writing nothing.
  const p1 = S.planRow({ cls: 'H', rule: 'nonReview' }, d, { tally: twoOfThree, now: NOW });
  assert.equal(p1.action, 'deliberate');
  assert.equal(p1.edits, undefined);
  assert.equal(p1.stamp, undefined);
  // Second round: still 2-1 keeps it held, final for this body (no recheck date).
  const p = S.planRow({ cls: 'H', rule: 'nonReview' }, d, { tally: twoOfThree, round: 2, now: NOW });
  assert.equal(p.action, 'kept-after-second-round');
  assert.equal(p.edits, undefined);
  assert.equal(p.stamp.H.recheckAfter, undefined);
  assert.equal(p.stamp.H.round, 2);
  const split = S.tallyVotes([{ verdict: 'review' }, { verdict: 'not_review' }]);
  assert.equal(S.planRow({ cls: 'H', rule: 'nonReview' }, d, { tally: split, now: NOW }).action, 'deliberate');
  assert.equal(S.planRow({ cls: 'H', rule: 'nonReview' }, d, { tally: split, round: 2, now: NOW }).action, 'kept-after-second-round');
  const stands = S.tallyVotes([{ verdict: 'other_production' }, { verdict: 'other_production' }, { verdict: 'review' }]);
  const fs2 = S.planRow({ cls: 'X', rule: 'wrongProduction' }, held('wrongProduction'), { tally: stands, now: NOW });
  assert.equal(fs2.action, 'flag-stands');
  assert.equal(fs2.stamp.X.verdict, 'other_production');
});

test('planRow: no quorum counts failures on the same body; a locked record is left alone', () => {
  let d = held('nonReview');
  for (let i = 1; i <= S.MAX_FAILURES; i++) {
    const p = S.planRow({ cls: 'H', rule: 'nonReview' }, d, { tally: S.tallyVotes([{ verdict: null }]), now: NOW });
    assert.equal(p.action, 'failed');
    d = S.applyPlan(d, p, NOW);
    assert.equal(S.failureCount(d, 'H'), i);
    assert.equal(S.liveSettlement(d, 'H', NOW), null);
  }
  const locked = { ...held('nonReview'), _locked: true };
  assert.equal(S.planRow({ cls: 'H', rule: 'nonReview' }, locked, { tally: unanimous(), now: NOW }).action, 'kept-locked');
});

test('a verdict is bound to the body judged: a refetched body reopens the question', () => {
  const d = held('wrongProduction');
  const p = S.planRow({ cls: 'X', rule: 'wrongProduction' }, d, { tally: S.tallyVotes([{ verdict: 'not_review' }, { verdict: 'not_review' }]), now: NOW });
  const settled = S.applyPlan(JSON.parse(JSON.stringify(d)), p, NOW);
  assert.ok(S.liveSettlement(settled, 'X', NOW));
  assert.equal(S.liveSettlement({ ...settled, fullText: `${settled.fullText} New paragraph from a refetch.` }, 'X', NOW), null);
});

test('settleRecord: a unanimous review releases the rule, records an approvedFixes entry and a stamp', async () => {
  const d = held('cvWrongArticleHighConfidence');
  let prompts = 0;
  const r = await settleRecord({ cls: 'H' }, d, {
    show, filePath: FP, explain: explainExclusion, voterCount: 3, now: NOW,
    prompt: () => { prompts++; return 'p'; },
    castVote: async () => [{ model: 'claude', verdict: 'review' }, { model: 'openai', verdict: 'review' }, { model: 'gemini', verdict: 'review' }],
  });
  assert.equal(prompts, 1);
  assert.equal(r.action, 'release cvWrongArticleHighConfidence');
  assert.equal(r.changed, true);
  assert.equal(explainExclusion(r.next, show, FP), null);
  const fix = r.next.approvedFixes.at(-1);
  assert.equal(fix.by, S.SETTLER);
  assert.deepEqual(fix.votes, { review: 3 });
  assert.equal(r.next[S.STAMP].H.verdict, 'review');
  assert.deepEqual(r.next[S.STAMP].H.released, ['cvWrongArticleHighConfidence']);
  assert.equal(d.wrongArticleManualClear, undefined, 'the input record is not mutated');
});

test('settleRecord: one review verdict lifts each releasable rule in turn (wrongProduction, then the rejection)', async () => {
  const d = { ...held('wrongProduction'), rejectionReason: 'wrong_production', rejectedAt: '2025-04-01', rejectionReasoning: 'x' };
  assert.equal(explainExclusion(d, show, FP), 'wrongProduction');
  const r = await settleRecord({ cls: 'X' }, d, {
    show, filePath: FP, explain: explainExclusion, voterCount: 2, now: NOW, prompt: () => 'p',
    castVote: async () => [{ model: 'openai', verdict: 'review' }, { model: 'gemini', verdict: 'review' }],
  });
  assert.equal(explainExclusion(r.next, show, FP), null, r.action);
  assert.match(r.action, /^release wrongProduction/);
});

test('settleRecord: one doubt filed as wrong production AND wrong show is lifted whole (BRO-10427)', async () => {
  // The shape the content check leaves: both flags plus incompleteReason; a url that does not name the show.
  const d = { ...base(), url: 'https://www.nytimes.com/2025/03/02/theater/two-plays.html', wrongProduction: true, wrongProductionReason: 'CV-promoted: another play',
    wrongShow: true, wrongShowReason: 'CV-promoted: another play', incompleteReason: 'wrong_content', contentTier: 'invalid' };
  const vote = (verdict) => async () => ['claude', 'openai', 'gemini'].map((model) => ({ model, verdict }));
  const opts = { show, filePath: FP, explain: explainExclusion, prompt: () => 'P', voterCount: 3, now: NOW };
  const r = await settleRecord({ cls: 'H' }, d, { ...opts, castVote: vote('review') });
  assert.doesNotMatch(r.action, /still excluded/);
  assert.equal(explainExclusion(r.next, show, FP), null);
  assert.equal(r.next.wrongShowManualClear, true);
  const stays = await settleRecord({ cls: 'H' }, d, { ...opts, castVote: vote('not_review') });
  assert.equal(stays.next.wrongShow, true, 'a "not a review" vote lifts nothing');
});

test('settleRecord: a release that does not lift the rule writes no edit and counts a failure', async () => {
  const d = held('nonReview');
  const r = await settleRecord({ cls: 'H' }, d, {
    show, filePath: FP, explain: () => 'nonReview', voterCount: 3, now: NOW, prompt: () => 'p',
    castVote: async () => [{ model: 'a', verdict: 'review' }, { model: 'b', verdict: 'review' }, { model: 'c', verdict: 'review' }],
  });
  assert.match(r.action, /^release-ineffective/);
  assert.equal(r.next.isNonReview, true);
  assert.equal(r.next.nonReviewManualClear, undefined);
  assert.equal(r.next.approvedFixes, undefined);
  assert.equal(S.failureCount(r.next, 'H'), 1);
});

test('settleRecord: under two voters nothing is paid for and the attempt counts as a failure', async () => {
  let called = false;
  const r = await settleRecord({ cls: 'H' }, held('nonReview'), {
    show, filePath: FP, explain: explainExclusion, voterCount: 1, now: NOW, prompt: () => 'p',
    castVote: async () => { called = true; return []; },
  });
  assert.equal(called, false);
  assert.equal(r.action, 'failed');
  assert.equal(S.failureCount(r.next, 'H'), 1);
});

test('settleRecord: a file another rule now includes is left as it is', async () => {
  const r = await settleRecord({ cls: 'H' }, base(), { show, filePath: FP, explain: explainExclusion, voterCount: 3, prompt: () => 'p', castVote: async () => { throw new Error('no vote'); } });
  assert.equal(r.action, 'already-included');
  assert.equal(r.changed, false);
});

test('held-out queue: a file with a live model verdict leaves the queue; a refetch brings it back', () => {
  const qShow = { id: 's', openingDate: '2026-11-03', cast: [{ name: 'Ann Lee' }, { name: 'Bob Ray' }, { name: 'Cy Doe' }] };
  const today = new Date('2026-11-21T00:00:00Z');
  const rec = { contentTier: 'complete', assignedScore: 70, fullText: 'Ann Lee and Bob Ray and Cy Doe shine.', url: 'https://x.test/r' };
  const opts = { today, explain: () => 'nonReview' };
  assert.ok(queueCandidate(rec, qShow, 'f.json', opts));
  const p = S.planRow({ cls: 'H', rule: 'nonReview' }, rec, { tally: S.tallyVotes([{ verdict: 'not_review' }, { verdict: 'not_review' }]), now: today.getTime() });
  const settled = S.applyPlan(JSON.parse(JSON.stringify(rec)), p, today.getTime());
  assert.equal(queueCandidate(settled, qShow, 'f.json', opts), null);
  assert.ok(queueCandidate({ ...settled, fullText: `${settled.fullText} Cy Doe again.` }, qShow, 'f.json', opts));
});

test('cross-show audit: kept-by-hand and vote-settled suspects are not open; failures are reported', (t) => {
  const { makeTmpDir } = require('../../scripts/lib/tmpdir-for-tests.js');
  const { scanCrossShowUrlFlags } = require('../../scripts/audit-cross-show-url-flags.js');
  const dir = makeTmpDir(t, 'xshow-');
  const shows = [
    { id: 'play-2010', title: 'The Play', openingDate: '2010-04-01', closingDate: '2010-09-01' },
    { id: 'play-west-end-2020', title: 'The Play', openingDate: '2020-04-01', closingDate: '2020-09-01' },
  ];
  fs.writeFileSync(path.join(dir, 'shows.json'), JSON.stringify(shows));
  fs.mkdirSync(path.join(dir, 'rt', 'play-2010'), { recursive: true });
  const flagged = (extra) => ({ showId: 'play-2010', url: 'https://x.test/a', fullText: 'The Play is fine.', publishDate: '2010-04-05', wrongProduction: true, wrongProductionNote: 'Same URL correctly belongs in play-west-end-2020', ...extra });
  const settledRec = (() => { const d = flagged({ url: 'https://x.test/b' }); return S.applyPlan(d, S.planRow({ cls: 'X', rule: 'wrongProduction' }, d, { tally: S.tallyVotes([{ verdict: 'not_review' }, { verdict: 'not_review' }]), now: NOW }), NOW); })();
  const failedRec = (() => { const d = flagged({ url: 'https://x.test/c' }); return S.applyPlan(d, S.planRow({ cls: 'X', rule: 'wrongProduction' }, d, { tally: S.tallyVotes([]), now: NOW }), NOW); })();
  fs.writeFileSync(path.join(dir, 'rt', 'play-2010', 'open--a.json'), JSON.stringify(flagged()));
  fs.writeFileSync(path.join(dir, 'rt', 'play-2010', 'settled--b.json'), JSON.stringify(settledRec));
  fs.writeFileSync(path.join(dir, 'rt', 'play-2010', 'failed--c.json'), JSON.stringify(failedRec));
  fs.writeFileSync(path.join(dir, 'rt', 'play-2010', 'kept--d.json'), JSON.stringify(flagged({ url: 'https://x.test/d' })));
  fs.writeFileSync(path.join(dir, 'reviewed.json'), JSON.stringify({ 'play-2010/kept--d.json': 'flag stands' }));
  const out = scanCrossShowUrlFlags({ root: path.join(dir, 'rt'), showsPath: path.join(dir, 'shows.json'), reviewedPath: path.join(dir, 'reviewed.json'), now: NOW });
  const by = Object.fromEntries(out.suspects.map((s) => [s.file.split('/')[1], s]));
  assert.equal(out.suspects.length, 4);
  assert.equal(by['open--a.json'].settled, false);
  assert.equal(by['settled--b.json'].settled, true);
  assert.equal(by['failed--c.json'].settlerFailures, 1);
  assert.equal(by['kept--d.json'].reviewed, true);
});

test('the vote prompt names the other productions of the title and never carries a verdict from the file', () => {
  const sibs = S.siblingProductions(show, [show, { id: 'test-show-west-end-2027', title: 'Test Show', venue: 'Palace', market: 'west-end', openingDate: '2027-01-01' }, { id: 'other', title: 'Other' }]);
  assert.deepEqual(sibs.map((s) => s.id), ['test-show-west-end-2027']);
  const prompt = S.buildPrompt(show, held('nonReview'), sibs);
  assert.match(prompt, /Other productions with the same title/);
  assert.match(prompt, /Palace/);
  assert.doesNotMatch(prompt, /auto \(not a review\)/);
});

// Ship-review (BRO-9281): the release must survive the REAL write guard and the push-time restore, or the next run
// re-votes and re-bills. A stale writer (built before the release) must not put the exclusion back.
test('real write guard + push restore: each release sticks and a stale writer cannot undo it', async (t) => {
  const { makeTmpDir } = require('../../scripts/lib/tmpdir-for-tests.js');
  const { safeWriteReview } = require('../../scripts/lib/review-write-guard.js');
  const { reconcileProtectedFields } = require('../../scripts/lib/restore-protected-fields.js');
  for (const rule of Object.keys(HELD)) {
    // One folder per record: siblings with the same url and text would read as duplicates of each other.
    const dir = path.join(makeTmpDir(t, `held-out-guard-${rule}-`), 'test-show-2025');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'nytimes--jane-critic.json');
    const d = held(rule);
    fs.writeFileSync(file, JSON.stringify(d, null, 2));
    const r = await settleRecord({ cls: 'H' }, d, {
      show, filePath: file, explain: explainExclusion, voterCount: 3, now: NOW, prompt: () => 'p',
      castVote: async () => [{ model: 'a', verdict: 'review' }, { model: 'b', verdict: 'review' }, { model: 'c', verdict: 'review' }],
    });
    assert.match(r.action, /^release/, `${rule}: ${r.action}`);
    const w = safeWriteReview(file, r.next);
    assert.notEqual(w && w.wrote, false, `${rule}: write refused (${w && w.skipped})`);
    const written = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(explainExclusion(written, show, file), null, `${rule}: still excluded after the real write`);
    assert.equal(written[S.STAMP].H.verdict, 'review', `${rule}: stamp lost`);
    // A stale CI writer pushes the pre-release copy over it; the restore must keep the release.
    const stale = JSON.parse(JSON.stringify(d));
    reconcileProtectedFields(stale, written, written);
    assert.equal(explainExclusion(stale, show, file), null, `${rule}: a stale writer put the exclusion back (${explainExclusion(stale, show, file)}) ${JSON.stringify({ nmc: stale.nonReviewManualClear, rr: stale.rejectionReason })}`);
    assert.ok(stale[S.STAMP] && stale[S.STAMP].H, `${rule}: the push restore dropped the settler stamp`);
  }
});

test('class guard: the settler stamp is a protected field, like the coverage-holes one', () => {
  const { PROTECTED_FIELDS } = require('../../scripts/lib/review-write-guard.js');
  const list = Array.isArray(PROTECTED_FIELDS) ? PROTECTED_FIELDS : [...PROTECTED_FIELDS];
  assert.ok(list.includes(S.STAMP));
  assert.ok(list.includes('coverageHoleSettlement'));
});

test('held-out queue: a live cross-show (X) verdict also keeps the file out of H, so it is never voted on twice', () => {
  const qShow = { id: 's', openingDate: '2026-11-03', cast: [{ name: 'Ann Lee' }, { name: 'Bob Ray' }, { name: 'Cy Doe' }] };
  const today = new Date('2026-11-21T00:00:00Z');
  const rec = { contentTier: 'complete', assignedScore: 70, fullText: 'Ann Lee and Bob Ray and Cy Doe shine.', url: 'https://x.test/r' };
  const opts = { today, explain: () => 'wrongProduction' };
  const tally = S.tallyVotes([{ verdict: 'review' }, { verdict: 'not_review' }]);
  const p = S.planRow({ cls: 'X', rule: 'wrongProduction' }, rec, { tally, round: 2, now: today.getTime() });
  assert.equal(p.action, 'kept-after-second-round');
  const held = S.applyPlan(JSON.parse(JSON.stringify(rec)), p, today.getTime());
  assert.equal(queueCandidate(held, qShow, 'f.json', opts), null);
});

test('orderRows: fewer failures first, and the two queues alternate so neither can starve the other', () => {
  const { orderRows } = require('../../scripts/settle-held-out-reviews.js');
  const xs = [1, 2, 3].map((i) => ({ cls: 'X', file: `x${i}`, settlerFailures: 0 }));
  const hs = [1, 2].map((i) => ({ cls: 'H', file: `h${i}`, settlerFailures: 0 }));
  hs.push({ cls: 'H', file: 'h-stuck', settlerFailures: 2 });
  assert.deepEqual(orderRows(xs, hs).map((r) => r.file), ['x1', 'h1', 'x2', 'h2', 'x3', 'h-stuck']);
});

test('releaseDecision: the backtest and planRow share one rule; 2-1 for review is not a release', () => {
  const t = (vs) => S.releaseDecision(S.tallyVotes(vs.map((verdict) => ({ verdict }))));
  assert.equal(t(['review', 'review', 'review']), 'release');
  assert.equal(t(['review', 'review']), 'release');
  assert.equal(t(['review', 'review', 'not_review']), 'not-unanimous');
  assert.equal(t(['review', 'not_review']), 'split');
  assert.equal(t(['not_review', 'not_review', 'review']), 'stands');
  assert.equal(t(['review']), 'no-quorum');
});

test('real write guard: a locked record keeps its kept-locked stamp (it never re-enters every run)', async (t) => {
  const { makeTmpDir } = require('../../scripts/lib/tmpdir-for-tests.js');
  const { safeWriteReview } = require('../../scripts/lib/review-write-guard.js');
  const dir = path.join(makeTmpDir(t, 'held-out-locked-'), 'test-show-2025');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'nytimes--jane-critic.json');
  const d = { ...held('wrongProduction'), _locked: true };
  fs.writeFileSync(file, JSON.stringify(d, null, 2));
  const r = await settleRecord({ cls: 'H' }, d, { show, filePath: file, explain: explainExclusion, voterCount: 3, now: NOW, prompt: () => 'p', castVote: async () => { throw new Error('no vote on a locked record'); } });
  assert.equal(r.action, 'kept-locked');
  safeWriteReview(file, r.next);
  const written = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(written[S.STAMP].H.verdict, 'locked');
  assert.equal(written.wrongProduction, true);
});

// Every flag explainExclusion's nonReview rule reads (the 2026-12-13 backfill found 14 unanimous releases that did not
// lift because only isNonReview was cleared). Each must lift through the real write guard and survive a stale writer.
const NONREVIEW_VARIANTS = {
  nonReviewFlag: { nonReviewFlag: true, nonReviewType: 'garbage_scrape' },
  isNotReview: { isNotReview: true, isNotReviewReason: 'auto' },
  allThree: { isNonReview: true, isNotReview: true, nonReviewFlag: true },
};

test('class guard: a nonReview release lifts every nonReview flag, through the real guard and a stale writer', async (t) => {
  const { makeTmpDir } = require('../../scripts/lib/tmpdir-for-tests.js');
  const { safeWriteReview } = require('../../scripts/lib/review-write-guard.js');
  const { reconcileProtectedFields } = require('../../scripts/lib/restore-protected-fields.js');
  for (const [name, flags] of Object.entries(NONREVIEW_VARIANTS)) {
    const dir = path.join(makeTmpDir(t, `held-out-nr-${name}-`), 'test-show-2025');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'nytimes--jane-critic.json');
    const d = { ...base(), ...flags };
    assert.equal(explainExclusion(d, show, file), 'nonReview', `${name}: fixture not held by nonReview`);
    fs.writeFileSync(file, JSON.stringify(d, null, 2));
    const r = await settleRecord({ cls: 'H' }, d, {
      show, filePath: file, explain: explainExclusion, voterCount: 3, now: NOW, prompt: () => 'p',
      castVote: async () => [{ model: 'a', verdict: 'review' }, { model: 'b', verdict: 'review' }, { model: 'c', verdict: 'review' }],
    });
    assert.match(r.action, /^release nonReview/, `${name}: ${r.action}`);
    safeWriteReview(file, r.next);
    const written = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(explainExclusion(written, show, file), null, `${name}: still excluded after the real write`);
    const stale = JSON.parse(JSON.stringify(d));
    reconcileProtectedFields(stale, written, written);
    assert.equal(explainExclusion(stale, show, file), null, `${name}: a stale writer put it back (${explainExclusion(stale, show, file)})`);
  }
});

test('nonReviewContent has no clear a fix plan may set, so the vote leaves it (kept-other-rule, never a failure)', () => {
  const d = { ...base(), nonReviewContent: true };
  assert.equal(explainExclusion(d, show, FP), 'nonReview');
  assert.equal(S.releaseEdits('nonReview', d), null);
  assert.equal(S.planRow({ cls: 'H', rule: 'nonReview' }, d, { now: NOW }).action, 'kept-other-rule');
});

// 2026-12-14 (owner: "figure out how to handle them automatically"): a split no longer waits 30 days for a re-vote.
const asVotes = (arr) => arr.map((v, i) => ({ model: ['claude', 'openai', 'gemini'][i], verdict: v, why: `reason ${i}` }));
const settleWith = (rounds, d = held('nonReview')) => {
  const prompts = [];
  return settleRecord({ cls: 'H' }, d, {
    show, filePath: FP, explain: explainExclusion, voterCount: 3, now: NOW,
    prompt: () => 'Q\nPAGE TEXT:\n"""\nbody\n"""',
    castVote: async (p) => { prompts.push(p); return asVotes(rounds[prompts.length - 1]); },
  }).then((r) => ({ ...r, prompts }));
};

test('second round: a 2-1 split is asked again with the first answers attached, and a unanimous review releases', async () => {
  const r = await settleWith([['review', 'review', 'not_review'], ['review', 'review', 'review']]);
  assert.equal(r.prompts.length, 2);
  assert.match(r.prompts[1], /Reviewer 1: review \(reason 0\)/);
  assert.match(r.prompts[1], /Reviewer 3: not_review \(reason 2\)/);
  assert.ok(r.prompts[1].indexOf('Reviewer 1') < r.prompts[1].indexOf('PAGE TEXT:'), 'answers go before the page text');
  assert.doesNotMatch(r.prompts[1], /claude|openai|gemini/i, 'models are not named');
  assert.match(r.action, /^release nonReview/);
  assert.equal(r.next.heldOutSettlement.H.round, 2);
  assert.equal(explainExclusion(r.next, show, FP), null);
});

test('second round: still split keeps the file held, final for this body; the queue stops listing it', async () => {
  const r = await settleWith([['review', 'review', 'not_review'], ['review', 'review', 'other_production']]);
  assert.equal(r.action, 'kept-after-second-round');
  assert.equal(r.prompts.length, 2);
  assert.equal(explainExclusion(r.next, show, FP), 'nonReview');
  assert.ok(S.liveSettlement(r.next, 'H', NOW + 400 * 864e5), 'a second-round hold does not expire');
  assert.equal(S.liveSettlement({ ...r.next, fullText: 'A fresh fetch. '.repeat(80) }, 'H', NOW), null, 'a new body re-opens it');
});

test('second round: the models agreeing it is not a review in round two settles it as flag-stands', async () => {
  const r = await settleWith([['review', 'review', 'not_review'], ['not_review', 'not_review', 'not_review']]);
  assert.equal(r.action, 'flag-stands');
  assert.equal(r.next.heldOutSettlement.H.round, 2);
});

test('a unanimous first round never pays for a second', async () => {
  const r = await settleWith([['review', 'review', 'review']]);
  assert.equal(r.prompts.length, 1);
  assert.match(r.action, /^release/);
});

test('legacy: a split stamped before the second round existed re-opens once; a second-round hold does not', () => {
  const d = held('nonReview');
  const legacy = S.applyPlan(JSON.parse(JSON.stringify(d)), { stamp: { H: { verdict: 'split-kept-held', by: S.SETTLER, boundTo: S.binding(d), recheckAfter: new Date(NOW + 30 * 864e5).toISOString() } } });
  assert.equal(S.liveSettlement(legacy, 'H', NOW), null);
  const p = S.planRow({ cls: 'H', rule: 'nonReview' }, d, { tally: S.tallyVotes(asVotes(['review', 'review', 'not_review'])), round: 2, now: NOW });
  const final = S.applyPlan(JSON.parse(JSON.stringify(d)), p, NOW);
  assert.ok(S.liveSettlement(final, 'H', NOW));
});

test('a pingback list is not voted on: held as bad text until a new body arrives', async () => {
  const dump = Array.from({ length: 30 }, (_, i) => `[…] a short excerpt about Test Show number ${i} […]`).join(' ');
  const d = { ...held('nonReview'), fullText: dump };
  const r = await settleWith([], d);
  assert.equal(r.prompts.length, 0, 'no model is paid for');
  assert.equal(r.action, 'bad-text-kept-held');
  assert.ok(S.liveSettlement(r.next, 'H', NOW + 400 * 864e5));
  // A real review followed by a pingback list keeps its long run: it is voted on as normal.
  const tail = { ...held('nonReview'), fullText: `${'Test Show at the Imperial is a triumph of staging and song. '.repeat(40)} ${dump}` };
  const r2 = await settleWith([['review', 'review', 'review']], tail);
  assert.equal(r2.prompts.length, 1);
});

test('second round: a first-round dissenter that fails in round two never leaves a release (ship-check)', async () => {
  const d = held('nonReview');
  let call = 0;
  const run = (err) => settleRecord({ cls: 'H' }, d, {
    show, filePath: FP, explain: explainExclusion, voterCount: 3, now: NOW, prompt: () => 'Q\nPAGE TEXT:\nbody',
    castVote: async () => (++call % 2 === 1
      ? asVotes(['review', 'review', 'not_review'])
      : [...asVotes(['review', 'review']), { model: 'gemini', verdict: null, error: err }]),
  });
  const capped = await run('spend cap reached');
  assert.match(capped.action, /^deferred/);
  assert.equal(capped.changed, false);
  const errored = await run('timeout');
  assert.equal(errored.action, 'failed');
  assert.equal(explainExclusion(errored.next, show, FP), 'nonReview', 'still held');
  assert.equal(errored.next.heldOutSettlement.H.failures, 1);
});

test('second round: the note goes before the first PAGE TEXT marker even when the page contains the words', () => {
  const p = S.buildSecondRoundPrompt('Q\nPAGE TEXT:\n"x PAGE TEXT: y"', asVotes(['review', 'not_review']));
  assert.ok(p.indexOf('Reviewer 1') < p.indexOf('PAGE TEXT:'));
  assert.ok(p.endsWith('"x PAGE TEXT: y"'));
});

// ── Class M (BRO-10085): rules that never read the text, on an article that names this run ──────────────────────────
const { ownRunHold, explainWithMarketGate, explainForVote, marketMaps, namesOwnRun } = require('../../scripts/lib/own-run-holds.js');
const london = { id: 'test-show-west-end-2025', title: 'Test Show', openingDate: '2025-03-01', closingDate: '2025-09-01', status: 'closed', category: 'west-end', venue: "Wyndham's Theatre", cast: [{ name: 'Ada Lovely' }, { name: 'Ben Trovato' }] };
const usOnLondon = (over = {}) => ({
  ...base(), showId: london.id, outletId: 'nysr', outlet: 'New York Stage Review', criticName: 'Jane Critic', url: 'https://nystagereview.com/2025/03/02/test-show/',
  fullText: "Test Show at Wyndham's Theatre is a triumph. ".repeat(60), ...over,
});
const LFP = '/tmp/held-out-settler/test-show-west-end-2025/nysr--jane-critic.json';
const settleM = (d, verdicts, sh = london, fp = LFP) => settleRecord({ cls: 'M' }, d, {
  show: sh, filePath: fp, explain: explainWithMarketGate, voterCount: 2, now: NOW, prompt: () => 'p',
  castVote: async () => verdicts.map((verdict, i) => ({ model: `m${i}`, verdict })),
});

test('class M: a New York review of a London run is released by a unanimous vote, past both the flag and the market gate', async () => {
  const flagged = usOnLondon({ wrongProduction: true, wrongProductionNote: 'Cross-market: US outlet "nysr" reviewing London show' });
  for (const d of [usOnLondon(), flagged]) {
    const rule = explainWithMarketGate(d, london, LFP);
    assert.equal(ownRunHold(d, london, rule), 'crossMarket');
    const r = await settleM(d, ['review', 'review']);
    assert.equal(explainWithMarketGate(r.next, london, LFP), null, r.action);
    const kept = await settleM(d, ['other_production', 'other_production']);
    assert.ok(explainWithMarketGate(kept.next, london, LFP), 'a no keeps it off');
    assert.ok(S.liveSettlement(kept.next, 'M', NOW));
  }
});

test('class M asks only about a long article, dated in this run, that names its theatre or two of its cast', () => {
  const hold = (d) => ownRunHold(d, london, explainWithMarketGate(d, london, LFP));
  assert.equal(hold(usOnLondon({ publishDate: '2024-03-02' })), null, 'another year is another run');
  assert.equal(hold(usOnLondon({ fullText: 'Test Show on Broadway is a triumph. '.repeat(60) })), null);
  assert.equal(hold(usOnLondon({ fullText: "Test Show at Wyndham's Theatre." })), null);
  assert.equal(hold(usOnLondon({ fullText: 'Ada Lovely and Ben Trovato shine. '.repeat(60) })), 'crossMarket');
  assert.equal(ownRunHold(usOnLondon({ wrongProduction: true, wrongProductionReason: 'names another run' }), london, 'wrongProduction'), null, 'a flag from a judge that read the text is not in this class');
  // Every New York review says "Broadway": it is not evidence for the theatre of that name.
  assert.equal(namesOwnRun({ fullText: 'A hit on Broadway. '.repeat(60) }, { venue: 'Broadway Theatre' }), false);
});

test('class M asks about a review another run of the title took on a date guess, and only a unanimous yes brings it back (BRO-10035)', async () => {
  const guessed = (over = {}) => ({ ...base(), showId: london.id, outletId: 'timeout-london', outlet: 'Time Out London', criticName: 'Jane Critic', url: 'https://www.timeout.com/london/theatre/test-show-review',
    publishDate: '2025-03-02', fullText: 'Test Show is a triumph with its new star. '.repeat(60), wrongProduction: true, wrongProductionReason: 'ambiguous-production', ...over });
  const fp = '/tmp/held-out-settler/test-show-west-end-2025/timeout-london--jane-critic.json';
  const hold = (d) => ownRunHold(d, london, explainWithMarketGate(d, london, fp));
  assert.equal(hold(guessed()), 'ambiguousProduction');
  assert.equal(hold(guessed({ publishDate: '2024-03-02' })), null, 'dated in another run');
  assert.equal(hold(guessed({ fullText: 'Test Show.' })), null, 'nothing to read');
  assert.equal((await settleM(guessed(), ['review', 'review'], london, fp)).next.wrongProduction, false);
  assert.equal((await settleM(guessed(), ['review', 'other_production'], london, fp)).next.wrongProduction, true);
});

test('the director guard yields to a live vote on the same text, not to a stale one', () => {
  const { evaluateDirectorGuard } = require('../../scripts/lib/review-guards.js');
  const dirs = new Map([['ivo van hove', { newerId: 'test-show-2030', newerStart: '2030-01-01' }]]);
  const older = { ...show, creativeTeam: [{ name: 'Own Director', role: 'Director' }] };
  const d = { ...base(), fullText: `${base().fullText} Ivo van Hove was in the audience.` };
  assert.ok(evaluateDirectorGuard(d, older, dirs));
  const voted = S.applyPlan({ ...d }, S.planRow({ cls: 'M', rule: 'directorMismatch' }, d, { tally: unanimous(2), now: NOW }), NOW);
  assert.equal(evaluateDirectorGuard(voted, older, dirs), null);
  assert.ok(evaluateDirectorGuard({ ...voted, fullText: `${voted.fullText} A different page.` }, older, dirs));
});

test('an invented row is released only by class M, whose rows had their byline proven', () => {
  const S = require('../../scripts/lib/held-out-settlement.js');
  const d = { fabricatedEntry: true, url: 'https://x.com/a', fullText: 'x'.repeat(1200) };
  assert.equal(S.planRow({ cls: 'M', rule: 'fabricatedEntry' }, d).action, 'vote');
  assert.equal(S.planRow({ cls: 'H', rule: 'fabricatedEntry' }, d).action, 'kept-other-rule');
  assert.equal(S.planRow({ cls: 'X', rule: 'fabricatedEntry' }, d).action, 'kept-other-rule');
});

test('BRO-9295: a vote that brings a London paper back to a Broadway page also satisfies the data check', async () => {
  const { classifyReverseCrossMarket } = require('../../scripts/lib/cross-market-guard.js');
  const { clearForTarget } = require('../../scripts/lib/hidden-sibling-refile.js');
  const maps = marketMaps();
  const paper = [...maps.tier12Outlets].find((id) => maps.outletRegionMap[id] === 'london' && !maps.dualMarketOutlets.has(id));
  assert.ok(paper, 'the registry has a London tier 1/2 outlet');
  const broadway = { ...london, id: 'test-show-2025', category: 'broadway', venue: 'Music Box Theatre' };
  const file = `/tmp/held-out-settler/test-show-2025/${paper}--jane-critic.json`;
  const text = 'Test Show, now playing at the Music Box Theatre on Broadway, is a triumph. '.repeat(40);
  // The content check passed, so the rebuild's own gate lets the row through and nothing asked for the market marker.
  const d = usOnLondon({ showId: broadway.id, outletId: paper, outlet: paper, url: 'https://example.com/test-show-music-box', fullText: text, wrongProduction: true,
    contentVerification: { isValid: true, wrongProduction: false, confidence: 'high' } });
  const passes = (r) => classifyReverseCrossMarket({ region: 'london', isDualMarket: false, isTier12: true, isBroadway: true, allowCrossMarket: r.allowCrossMarket === true }).level !== 'error';
  const moved = clearForTarget(d, (x) => explainForVote(x, broadway, file), { openai: 'review', gemini: 'review' });
  assert.equal(moved.held, null);
  assert.ok(passes(moved.next), 'moved by the hidden-review vote');
  assert.equal(explainForVote(moved.next, broadway, file), null);
  const settled = await settleRecord({ cls: 'M' }, d, { show: broadway, filePath: file, explain: explainForVote, voterCount: 2, now: NOW, prompt: () => 'p',
    castVote: async () => ['a', 'b'].map((model) => ({ model, verdict: 'review' })) });
  assert.ok(passes(settled.next), settled.action);
  assert.equal(clearForTarget(d, (x) => explainWithMarketGate(x, broadway, file), {}).next.allowCrossMarket, undefined, 'the old question never asked for it');
});

test('a held file whose link the site already shows is not released beside it (Vulture, Home 2024)', () => {
  const { shownTwin } = require('../../scripts/settle-held-out-reviews.js');
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'twin-')), 'home-2024');
  fs.mkdirSync(dir);
  const put = (file, rec) => fs.writeFileSync(path.join(dir, file), JSON.stringify(rec));
  const url = 'https://www.vulture.com/article/home-review-2024.html';
  const right = { ...base(), outletId: 'vulture', criticName: 'Jackson McHenry', url };
  const wrong = { ...held('wrongShow'), outletId: 'vulture', criticName: 'Amelia Merrill', url: url.replace('https://www.', 'http://') };
  put('vulture--jackson-mchenry.json', right);
  put('vulture--amelia-merrill.json', wrong);
  put('nytg--amelia-merrill.json', { ...right, outletId: 'nytg', criticName: 'Amelia Merrill' });
  try {
    const all = () => true;
    assert.equal(shownTwin(wrong, 'vulture--amelia-merrill.json', dir, all), 'vulture--jackson-mchenry.json');
    assert.equal(shownTwin(wrong, 'vulture--amelia-merrill.json', dir, () => false), null, 'a twin the site does not show is no reason to hold this one');
    assert.equal(shownTwin({ ...wrong, url: 'https://www.vulture.com/article/other-2024.html' }, 'vulture--amelia-merrill.json', dir, all), null);
    assert.equal(shownTwin({ ...wrong, url: null }, 'vulture--amelia-merrill.json', dir, all), null);
    const next = S.copyOfShown(wrong, 'wrongShow', 'vulture--jackson-mchenry.json', NOW);
    assert.equal(next[S.STAMP].wrongShow.verdict, 'copy-of-shown');
    assert.ok(Date.parse(next[S.STAMP].wrongShow.recheckAfter) > NOW);
    assert.equal(next.wrongShow, true, 'it stays held');
    assert.equal(wrong[S.STAMP], undefined, 'the record passed in is untouched');
    assert.ok(S.liveSettlement(next, 'wrongShow', NOW + 86400000), 'the next run does not ask again');
    assert.equal(S.liveSettlement(next, 'wrongShow', NOW + 3 * 86400000), null, 'the shown file may be hidden since: looked at again within days');
  } finally { fs.rmSync(path.dirname(dir), { recursive: true, force: true, maxRetries: 5 }); }
});

// BRO-10532: a date-guard hold that names the show's own theater goes to the model vote.
{
  const holds = require('../../scripts/lib/own-run-holds.js');
  const settler = require('../../scripts/settle-held-out-reviews.js');
  const show = { id: 'kims-convenience-regional-2025', title: "Kim's Convenience", venue: 'Merrimack Repertory Theatre, Lowell, MA', category: 'regional', openingDate: '2025-09-24', previewsStartDate: '2025-09-24', closingDate: '2025-10-19' };
  const body = `At Merrimack Repertory Theatre the Kims keep their corner shop. ${'The performances are warm and the staging is sharp. '.repeat(40)}`;
  const held = { outletId: 'artsfuse', criticName: 'Robert Israel', url: 'https://artsfuse.org/1/kims/', publishDate: '2025-11-08', fullText: body,
    wrongProduction: true, wrongProductionNote: 'Date guard: review 2025-11-08 is 13d after 2025-10-19 (close+7d) — likely different production' };
  const hold = (d, s = show) => holds.ownRunHold(d, s, 'wrongProduction', 'x/artsfuse--robert-israel.json');

  test('date-guard hold naming the theater is asked about; city alone or another note is not', () => {
    assert.equal(hold(held), 'dateGuard');
    assert.equal(hold({ ...held, fullText: body.replace('Merrimack Repertory Theatre', 'a Lowell stage') }), null);
    assert.equal(hold({ ...held, wrongProductionNote: 'Same URL correctly belongs in another show' }), null);
  });

  test('a page that says it was written in an earlier year stays hidden', () => {
    assert.equal(hold({ ...held, fullText: `This review is from 2019. ${body}` }), null);
  });

  test('a streamed showing or a return run is never put to the vote', () => {
    assert.equal(hold({ ...held, fullText: `Now streaming online. ${body}` }), null);
    assert.equal(hold({ ...held, url: 'https://x.test/review-kims-streaming-online' }), null);
    assert.equal(hold({ ...held, fullText: `It now returns in a bigger space. ${body}` }), null);
    assert.equal(hold({ ...held, fullText: `It returns to Merrimack Repertory Theatre this fall. ${body}` }), null);
    assert.equal(hold({ ...held, fullText: `A star returns to the West End in this stream-of-consciousness play. ${body}` }), 'dateGuard');
  });

  test('a later return or a link live on another run is that run\'s review', () => {
    const later = { ...show, id: 'kims-2026', openingDate: '2025-11-01', previewsStartDate: '2025-11-01', closingDate: '2025-11-30' };
    assert.equal(settler.belongsElsewhere(held, show, [show, later], new Map()), true);
    assert.equal(settler.belongsElsewhere(held, show, [show], new Map()), false);
    const { canonicalArticleKey } = require('../../scripts/lib/review-normalization.js');
    assert.equal(settler.belongsElsewhere(held, show, [show], new Map([[canonicalArticleKey(held.url), ['kims-tour']]])), true);
  });

  test('short house names, over-long pages and the queue wiring', () => {
    assert.equal(hold({ ...held, fullText: `It returns to the Merrimack. ${body}` }), null);
    assert.equal(hold({ ...held, fullText: `${body}${'x '.repeat(20000)}` }), null);
    const fs = require('node:fs'); const path = require('node:path');
    const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'bro10532-'));
    fs.mkdirSync(path.join(dir, show.id));
    fs.writeFileSync(path.join(dir, show.id, 'a.json'), JSON.stringify(held));
    const collect = (shows) => settler.collectOwnRunRows({ shows, showsById: { [show.id]: show }, showDirs: [show.id], reviewDir: dir }).map((r) => r.file);
    assert.deepEqual(collect([show]), [`${show.id}/a.json`]);
    assert.deepEqual(collect([show, { ...show, id: 'kims-2026', openingDate: '2025-11-01', previewsStartDate: '2025-11-01', closingDate: '2025-11-30' }]), []);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('the prompt gives the run dates, and a unanimous vote clears with the honoured marker', async () => {
    assert.match(S.buildPrompt(show, held, []), /closed 2025-10-19[\s\S]*PAGE TEXT:/);
    const vote = (verdict) => S.settleRecord({ cls: 'M' }, held, { show, filePath: 'x/a.json', explain: holds.explainForVote, voterCount: 2,
      prompt: () => 'PAGE TEXT:', castVote: async () => [{ model: 'a', verdict }, { model: 'b', verdict }] });
    const yes = await vote('review');
    assert.equal(yes.next.wrongProduction, false);
    assert.equal(yes.next.wrongProductionManualClear, true);
    assert.equal((await vote('not_review')).next.wrongProduction, true);
  });
}
