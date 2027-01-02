// BRO-9286: live reviews the content check called "a different production" at low confidence stayed live until a
// session flagged them by hand (Jack and the Beanstalk at Hackney: the Greenwich and Nottingham pantos). The settler
// (scripts/lib/live-wrong-production-settlement.js + scripts/settle-live-wrong-production.js) settles them by model
// vote. These tests pin: which records are rows, that a flag needs every model, that the REAL explainExclusion
// excludes a flagged record, that a split or failure keeps today's site, and that hand verdicts are never re-asked.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
process.on('exit', require('../../scripts/lib/shows-json-fixture.js').useShowsFixture([]));

const S = require('../../scripts/lib/live-wrong-production-settlement.js');
const { explainExclusion } = require('../../scripts/lib/review-guards.js');
const { cvWrongProductionPromotion } = require('../../scripts/lib/cv-wrongproduction-promotion.js');

const NOW = Date.parse('2026-12-13T12:00:00Z');
const show = { id: 'jack-test-off-west-end-2026', title: 'Jack and The Beanstalk', openingDate: '2026-12-03', status: 'open', category: 'off-west-end', venue: 'Hackney Empire' };
const FP = '/tmp/live-wp-settler/jack-test-off-west-end-2026/south-london--michael-holland.json';
const base = () => ({
  showId: show.id, outletId: 'south-london', outlet: 'South London', criticName: 'Michael Holland',
  url: 'https://southlondon.co.uk/lifestyle/review-jack-the-beanstalk-greenwich-theatre/', publishDate: '2026-12-05',
  fullText: 'Jack and the Beanstalk at Greenwich Theatre is a riot of a panto with a fine dame and great songs. '.repeat(40),
  contentTier: 'complete', isFullReview: true,
  llmScore: { score: 82, confidence: 'high' }, assignedScore: 82,
  contentVerification: { isValid: true, wrongProduction: true, confidence: 'low', reviewedVenue: 'Greenwich Theatre', issues: ['Reviewed venue is Greenwich Theatre, not Hackney Empire'] },
});
const unanimous = (verdict, n = 3) => ({ outcome: 'decided', verdict, counts: { [verdict]: n }, answered: n });
const rowCtx = (d) => ({ live: explainExclusion(d, show, FP) === null, promotion: cvWrongProductionPromotion(d, show, { cvLowButStrong: false, laneHolds: false }), now: NOW });

test('fixture: the Greenwich review is live and the rebuild keeps the low-confidence verdict advisory', () => {
  const d = base();
  assert.equal(explainExclusion(d, show, FP), null);
  const p = cvWrongProductionPromotion(d, show, { cvLowButStrong: false, laneHolds: false });
  assert.equal(p.promote, false);
  assert.ok(S.ADVISORY_REASONS.has(p.reason), p.reason);
  assert.equal(S.whyNotRow(d, rowCtx(d)), null, 'it is a settler row');
});

test('hand verdicts, flags, locks and carve-outs are never re-asked', () => {
  const cases = {
    'hand-cleared': { wrongProductionManualClear: true },
    'hand-reviewed': { humanReviewedWrongProduction: false },
    locked: { _locked: true },
    'already-flagged': { wrongProduction: true },
    'cv-not-wrong-production': { contentVerification: { ...base().contentVerification, wrongProduction: false } },
  };
  for (const [why, extra] of Object.entries(cases)) {
    const d = { ...base(), ...extra };
    assert.equal(S.whyNotRow(d, { live: true, promotion: { promote: false, reason: 'cv-advisory' }, now: NOW }), why, why);
  }
  assert.equal(S.whyNotRow(base(), { live: true, promotion: { promote: false, reason: 'prior-run' }, now: NOW }), 'carve-out:prior-run');
  assert.equal(S.whyNotRow(base(), { live: false, promotion: { promote: false, reason: 'cv-advisory' }, now: NOW }), 'not-live');
});

// BRO-10359: a date waiver kept two rows out of the vote while the daily sweep reported them, so they could never clear.
test('every reason the rebuild gives for keeping a doubted review is either accepted by the sweep or put to the vote', () => {
  const { DELIBERATE_DECLINE_REASONS, NOT_HANDLED_REASONS } = require('../../scripts/lib/cv-wrongproduction-promotion.js');
  for (const reason of NOT_HANDLED_REASONS) {
    if (reason === 'already-flagged') continue; // hidden: neither a sweep row nor a question
    assert.ok(S.ADVISORY_REASONS.has(reason), `${reason}: the sweep reports it daily and nothing votes on it`);
  }
  for (const reason of S.ADVISORY_REASONS) assert.ok(NOT_HANDLED_REASONS.has(reason) || DELIBERATE_DECLINE_REASONS.has(reason), reason);
});

test('a date waiver does not vouch for the production: the row is voted on and a unanimous flag takes it off the site', async () => {
  const d = { ...base(), allowEarlyDate: true, contentVerification: { ...base().contentVerification, confidence: 'high' } };
  const p = cvWrongProductionPromotion(d, show, { cvLowButStrong: false, laneHolds: false });
  assert.equal(p.reason, 'allow-early-date');
  assert.equal(S.whyNotRow(d, { live: true, promotion: p, now: NOW }), null);
  // A rule that does vouch for the production is named instead, so its row is never put to the vote.
  const reason = (over, s = show, o = {}) => cvWrongProductionPromotion({ ...d, ...over }, s, { cvLowButStrong: false, laneHolds: false, ...o }).reason;
  assert.equal(reason({}, show, { laneHolds: true }), 'lane');
  assert.notEqual(reason({ allowCrossMarket: true }), 'allow-early-date');
  assert.equal(reason({}, { ...show, priorRuns: [{ openingDate: '2026-12-01', closingDate: '2026-12-10' }] }), 'prior-run');
  assert.equal(reason({}, { ...show, tourLegs: [{ startDate: '2026-12-01', endDate: '2026-12-10' }] }), 'tour-leg');
  const r = await S.settleRecord(d, {
    show, filePath: FP, explain: explainExclusion, voterCount: 3, now: NOW, prompt: () => 'p',
    castVote: async () => ['claude', 'openai', 'gemini'].map((model) => ({ model, verdict: 'other_production' })),
  });
  assert.equal(r.action, 'flag-wrong-production');
  assert.notEqual(explainExclusion(r.next, show, FP), null);
});

test('every model says another production: the review is flagged and the REAL rebuild rule excludes it', async () => {
  const d = base();
  const r = await S.settleRecord(d, {
    show, filePath: FP, explain: explainExclusion, voterCount: 3, now: NOW, prompt: () => 'p',
    castVote: async () => [{ model: 'claude', verdict: 'other_production' }, { model: 'openai', verdict: 'other_production' }, { model: 'gemini', verdict: 'other_production' }],
  });
  assert.equal(r.action, 'flag-wrong-production');
  assert.equal(r.next.wrongProduction, true);
  assert.match(r.next.wrongProductionReason, /Greenwich Theatre/);
  assert.notEqual(explainExclusion(r.next, show, FP), null, 'flagged review must leave the site');
  const fixes = r.next.approvedFixes.filter((x) => x.by === S.SETTLER);
  assert.deepEqual(fixes.map((x) => x.field).sort(), ['wrongProduction', 'wrongProductionReason']);
  assert.ok(fixes.every((x) => x.boundTo && x.boundTo.url), 'bound to the body judged');
  assert.equal(d.wrongProduction, undefined, 'input not mutated');
  // Now flagged: not a row any more.
  assert.equal(S.whyNotRow(r.next, { live: false, promotion: null, now: NOW }), 'already-flagged');
});

test('a flag needs every answering model; a 2-1 or a review verdict keeps the review live', () => {
  const d = base();
  const tally = { outcome: 'decided', verdict: 'other_production', counts: { other_production: 2, review: 1 }, answered: 3 };
  assert.equal(S.planRow(d, { tally, now: NOW }).action, 'deliberate', 'a disagreement gets a second round first');
  const twoOne = S.planRow(d, { tally, round: 2, now: NOW });
  assert.equal(twoOne.action, 'split-kept-live');
  assert.ok(!twoOne.edits);
  assert.equal(twoOne.stamp.recheckAfter, undefined, 'settled for this text');
  assert.equal(S.whyNotRow(S.applyPlan(base(), twoOne, NOW), rowCtx(d)), 'settled');
  const twoOfTwo = S.planRow(d, { tally: unanimous('other_production', 2), now: NOW });
  assert.equal(twoOfTwo.action, 'flag-wrong-production');
  const keep = S.planRow(d, { tally: unanimous('review'), now: NOW });
  assert.equal(keep.action, 'kept-live');
  assert.ok(!keep.edits);
  // Nobody calls it a review of this production and the content check doubted it too (BRO-9988).
  assert.equal(S.planRow({ ...d, url: null }, { tally: unanimous('not_review'), now: NOW }).action, 'flag-wrong-production');
  assert.equal(S.planRow(d, { tally: { outcome: 'split', counts: { not_review: 1, other_production: 1 }, answered: 2 }, now: NOW }).action, 'flag-wrong-production');
  const mixed = S.applyPlan(base(), S.planRow(d, { tally: { outcome: 'decided', verdict: 'other_production', counts: { not_review: 1, other_production: 2 }, answered: 3 }, now: NOW }), NOW);
  assert.ok(S.liveSettlement(mixed, NOW), 'that flag is a settled ruling');
  const NR = unanimous('not_review');
  const plan = (x, extra = {}) => S.planRow(x, { tally: NR, now: NOW, ...extra }).action;
  assert.equal(plan({ ...d, fullText: 'x'.repeat(20000) }), 'kept-live', 'only the first part was read');
  assert.equal(plan({ ...d, contentVerification: { ...d.contentVerification, contentHash: 'of-an-older-text' } }), 'kept-live', 'the doubt was about another text');
  assert.equal(plan({ ...d, url: null, contentVerification: undefined }, { doubted: true }), 'flag-wrong-production', 'the doubt sits on the duplicate copy');
  const undoubted = { ...d, contentVerification: { wrongProduction: false } };
  assert.equal(S.planRow(undoubted, { tally: unanimous('not_review'), now: NOW }).action, 'kept-live', 'without the doubt, not_review is not this settler\'s question');
});

test('a kept verdict is bound to the body: it settles the row until the text changes or the recheck passes', () => {
  const d = S.applyPlan(base(), S.planRow(base(), { tally: unanimous('review'), now: NOW }), NOW);
  assert.equal(S.whyNotRow(d, rowCtx(d)), 'settled');
  const refetched = { ...d, fullText: `${d.fullText} New paragraph.` };
  assert.equal(S.whyNotRow(refetched, rowCtx(refetched)), null, 'a new body re-opens the question');
  assert.equal(S.liveSettlement(d, NOW + (S.KEEP_RECHECK_DAYS + 1) * 864e5), null, 'recheck passed');
});

test('no quorum counts a failure on the record; MAX_FAILURES stops re-billing it', async () => {
  let d = base();
  for (let i = 0; i < S.MAX_FAILURES; i++) {
    const r = await S.settleRecord(d, { show, filePath: FP, explain: explainExclusion, voterCount: 1, now: NOW, prompt: () => 'p', castVote: async () => { throw new Error('must not vote with one voter'); } });
    assert.equal(r.action, 'failed');
    assert.equal(r.next.wrongProduction, undefined);
    d = r.next;
  }
  assert.equal(S.failureCount(d), S.MAX_FAILURES);
  assert.equal(S.whyNotRow(d, rowCtx(d)), 'settler-failing');
});

test('collectRows finds the live advisory review in a real directory and skips out-of-scope shows', () => {
  const { collectRows, inScope } = require('../../scripts/settle-live-wrong-production.js');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'live-wp-'));
  const rt = path.join(tmp, 'review-texts');
  const old = { ...show, id: 'old-show-2019', openingDate: '2019-01-01', status: 'closed' };
  for (const s of [show, old]) {
    fs.mkdirSync(path.join(rt, s.id), { recursive: true });
    fs.writeFileSync(path.join(rt, s.id, 'south-london--michael-holland.json'), JSON.stringify({ ...base(), showId: s.id }));
    fs.writeFileSync(path.join(rt, s.id, 'guardian--clean.json'), JSON.stringify({ ...base(), showId: s.id, outletId: 'guardian', contentVerification: { wrongProduction: false } }));
  }
  const showsPath = path.join(tmp, 'shows.json');
  fs.writeFileSync(showsPath, JSON.stringify({ shows: [show, old] }));
  const { rows } = collectRows({ reviewDir: rt, showsPath, recentDays: 90, now: NOW });
  assert.deepEqual(rows.map((r) => r.file), [`${show.id}/south-london--michael-holland.json`]);
  const all = collectRows({ reviewDir: rt, showsPath, all: true, now: NOW });
  assert.equal(all.rows.length, 2);
  assert.equal(inScope({ status: 'previews' }, { recentDays: 90, all: false, now: NOW }), true);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('a flag this settler placed is never re-voted and released by the held-out settler (two settlers must not fight)', () => {
  const { queueCandidate } = require('../../scripts/lib/held-out-queue.js');
  const flagged = S.applyPlan(base(), S.planRow(base(), { tally: unanimous('other_production'), now: NOW }), NOW);
  const opts = { today: new Date(NOW), explain: () => 'wrongProduction', ownShowEvidence: () => ({ strong: true }) };
  assert.equal(queueCandidate(flagged, show, FP, opts), null, 'settled flag skipped');
  // Red-then-green anchor: the same excluded review without our stamp WOULD be queued.
  const unstamped = { ...flagged };
  delete unstamped[S.STAMP];
  assert.ok(queueCandidate(unstamped, show, FP, opts), 'without the stamp the held-out queue picks it up');
  // A kept-live stamp does not hide a review some other rule later excludes.
  const kept = S.applyPlan(base(), S.planRow(base(), { tally: unanimous('review'), now: NOW }), NOW);
  assert.ok(queueCandidate(kept, show, FP, opts), 'kept-live stamp does not block the held-out queue');
});

test('the queue decision asks the lane predicate: a lane-bypassed review is never voted on', () => {
  const lane = require('../../scripts/lib/opening-night-lane/trust-model.js');
  const real = lane.laneBypasses;
  const why = () => S.queueDecision(base(), show, { live: true, now: NOW }).why;
  assert.equal(why(), null, 'fixture: a row without the lane');
  try {
    lane.laneBypasses = (d, guard) => guard === 'wrongProduction';
    assert.equal(why(), 'carve-out:lane');
  } finally { lane.laneBypasses = real; }
  assert.equal(S.whyNotRow(base(), { live: true, promotion: { promote: false, reason: 'lane' }, now: NOW }), 'carve-out:lane');
});

test('a flag retracts a fresh auto-clear breadcrumb so the restore cannot read it as a clear to undo', () => {
  const d = { ...base(), wrongProductionAutoCleared: true, wrongProductionAutoClearedAt: '2026-12-12T00:00:00Z' };
  const out = S.applyPlan(d, S.planRow(d, { tally: unanimous('other_production'), now: NOW }), NOW);
  assert.equal(out.wrongProduction, true);
  assert.ok(!out.wrongProductionAutoCleared && !out.wrongProductionAutoClearedAt, 'breadcrumb retracted');
});

test('the held-out queue skip lasts only while our flag is on (a later hand clear re-opens the queue)', () => {
  const { queueCandidate } = require('../../scripts/lib/held-out-queue.js');
  const flagged = S.applyPlan(base(), S.planRow(base(), { tally: unanimous('other_production'), now: NOW }), NOW);
  const opts = { today: new Date(NOW), explain: () => 'wrongShow', ownShowEvidence: () => ({ strong: true }) };
  const cleared = { ...flagged, wrongProduction: false };
  assert.ok(queueCandidate(cleared, show, FP, opts), 'flag off: our stamp no longer hides it');
});

test('rows the vote failed on 3x are reported as stuck and reach a worker-card alert (ids only)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwp-stuck-'));
  const rdir = path.join(dir, 'reviews', show.id);
  fs.mkdirSync(rdir, { recursive: true });
  let d = base();
  for (let i = 0; i < S.MAX_FAILURES; i++) d = S.applyPlan(d, S.planRow(d, { tally: { outcome: 'no-quorum', answered: 1 }, now: NOW }), NOW);
  fs.writeFileSync(path.join(rdir, 'south-london--michael-holland.json'), JSON.stringify(d));
  fs.writeFileSync(path.join(dir, 'shows.json'), JSON.stringify([show]));
  const { collectRows } = require('../../scripts/settle-live-wrong-production.js');
  const out = collectRows({ now: NOW, reviewDir: path.join(dir, 'reviews'), showsPath: path.join(dir, 'shows.json') });
  assert.equal(out.rows.length, 0);
  assert.equal(out.stuck.length, 1);
  // BRO-9988: a day later it is asked again, and stays listed as stuck until a vote lands.
  const later = collectRows({ now: NOW + 24 * 3600000, reviewDir: path.join(dir, 'reviews'), showsPath: path.join(dir, 'shows.json') });
  assert.deepEqual([later.rows.length, later.stuck.length], [1, 1]);
  const [alert] = S.decideStuckAlert({ scanned: out.scanned, rows: out.stuck });
  assert.ok(alert, 'one alert decision');
  assert.ok(!JSON.stringify(alert).includes('riot of a panto'), 'never carries review text');
});

test('opening grades never count a model-vote settler fix as hand work (parity with every settler)', () => {
  const { MODEL_VOTE_SETTLERS } = require('../../scripts/lib/opening-grade.js');
  for (const lib of ['coverage-hole-settlement', 'held-out-settlement', 'live-wrong-production-settlement']) {
    const { SETTLER } = require(`../../scripts/lib/${lib}.js`);
    assert.ok(MODEL_VOTE_SETTLERS.has(SETTLER), `${lib} ${SETTLER}`);
  }
});

// BRO-9400: West End reviews whose URL names another venue (rebuild isVenueMismatch) were only written to
// data/audit/needs-human-review.json, re-queued on every rebuild and never answered (115 rows, Nov 1 - Dec 15).
// The same vote now settles them, and the rebuild stops re-queueing a body once it is settled.
const { isVenueMismatch } = require('../../scripts/lib/review-guards.js');
const weShow = { id: 'venue-test-west-end-2026', title: '1536', openingDate: '2026-05-01', status: 'open', category: 'west-end', venue: 'Ambassadors Theatre' };
const venueBase = () => ({
  ...base(), showId: weShow.id, outletId: 'standard', criticName: 'Nick Curtis',
  url: 'https://www.standard.co.uk/culture/theatre/1536-review-almeida-theatre-b123.html',
  contentVerification: { isValid: true, wrongProduction: false, confidence: 'high' },
});

test('venue-url-mismatch: a live review whose URL names another venue is a settler row without any cv verdict', () => {
  const d = venueBase();
  assert.equal(isVenueMismatch(d.url, weShow.venue, weShow.category).isMismatch, true, 'fixture really is a venue mismatch');
  const ctx = { live: true, promotion: { promote: false, reason: 'none' }, venueMismatch: true, now: NOW };
  assert.equal(S.whyNotRow(d, ctx), null);
  assert.equal(S.whyNotRow(d, { ...ctx, venueMismatch: false }), 'cv-not-wrong-production', 'without the venue signal it is not a row');
  assert.equal(S.whyNotRow(d, { ...ctx, promotion: { promote: false, reason: 'lane' } }), 'carve-out:lane', 'lane reviews are never voted on');
  assert.equal(S.whyNotRow({ ...d, wrongProductionManualClear: true }, ctx), 'hand-cleared');
  assert.equal(S.whyNotRow(d, { ...ctx, laneHolds: true }), 'carve-out:lane', 'the caller\'s own lane answer is honoured');
  const cvCarved = { ...d, contentVerification: { ...d.contentVerification, wrongProduction: true } };
  assert.equal(S.whyNotRow(cvCarved, { ...ctx, promotion: { promote: false, reason: 'prior-run' } }), 'carve-out:prior-run', 'a cv carve-out still stands');
});

test('venueQuestionSettled: unsettled, then settled by any vote outcome or a hand ruling, reopened by a new body', () => {
  const d = venueBase();
  assert.equal(S.venueQuestionSettled(d, NOW), false, 'unsettled rows keep being queued');
  for (const tally of [unanimous('review'), { outcome: 'split', counts: { review: 1, other_production: 1 }, answered: 2 }]) {
    const next = S.applyPlan(JSON.parse(JSON.stringify(d)), S.planRow(d, { tally, round: 2, now: NOW }), NOW);
    assert.equal(S.venueQuestionSettled(next, NOW), true, `settled after ${tally.outcome}`);
    assert.equal(S.whyNotRow(next, { live: true, promotion: null, venueMismatch: true, now: NOW }), 'settled');
    const refetched = { ...next, fullText: 'A different body of text about the Almeida run. '.repeat(30) };
    assert.equal(S.venueQuestionSettled(refetched, NOW), false, 'a refetched body reopens the question');
  }
  const failed = S.applyPlan(JSON.parse(JSON.stringify(d)), S.planRow(d, { tally: { outcome: 'no-quorum', answered: 0 }, now: NOW }), NOW);
  assert.equal(S.venueQuestionSettled(failed, NOW), false, 'a failed vote is not a settlement');
  assert.equal(S.venueQuestionSettled({ ...d, humanReviewedWrongProduction: false }, NOW), true, 'a hand ruling settles it');
});

test('the rebuild venue check consults venueQuestionSettled (wiring pin)', () => {
  const src = fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), '../../scripts/rebuild-all-reviews.js'), 'utf8');
  assert.match(src, /venueCheck\.isMismatch && !venueQuestionSettled\(data\)/);
});

test('a venue row kept live has no recheck date (no re-billing old shows); a cv row keeps its 45-day recheck', () => {
  const d = venueBase();
  const venueKept = S.planRow(d, { tally: unanimous('review'), venueRow: true, now: NOW });
  assert.equal(venueKept.stamp.recheckAfter, undefined);
  const cvKept = S.planRow(d, { tally: unanimous('review'), now: NOW });
  assert.ok(cvKept.stamp.recheckAfter);
});

// BRO-9988: a review of the 2014 film sat on a stage page for weeks because two models said so and the third did not.
const voters = (...v) => v.map((verdict, i) => (verdict === 'error' ? { model: `m${i}`, verdict: null, error: 'timeout' } : verdict === 'cap' ? { model: `m${i}`, verdict: null, error: 'spend cap' } : { model: `m${i}`, verdict, why: `because ${i}` }));
async function rounds(first, second, d = base()) {
  const prompts = [];
  const r = await S.settleRecord(d, { show, filePath: FP, explain: explainExclusion, voterCount: 3, now: NOW, prompt: () => 'Q\nPAGE TEXT:\nx', castVote: async (p) => { prompts.push(p); return prompts.length === 1 ? first : second; } });
  return { ...r, prompts };
}
const O = 'other_production';

test('models that disagree see each other\'s reasons and vote again in the same run', async () => {
  const r = await rounds(voters(O, O, 'review'), voters(O, O, O));
  assert.equal(r.action, 'flag-wrong-production');
  assert.equal(r.next[S.STAMP].round, 2);
  assert.match(r.prompts[1], /Reviewer 3: review \(because 2\)/);
  assert.equal((await rounds(voters(O, O, O), null)).prompts.length, 1, 'no second round when they agree');
});

test('still split after the second round: kept live, settled for this text, never asked again', async () => {
  const r = await rounds(voters(O, O, 'review'), voters(O, 'review', 'review'));
  assert.equal(r.next.wrongProduction, undefined);
  assert.equal(S.whyNotRow(r.next, { ...rowCtx(r.next), now: NOW + 20 * 864e5 }), 'settled');
});

test('a dissenter lost to an error in round two never leaves a unanimous flag behind', async () => {
  const r = await rounds(voters(O, O, 'review'), voters(O, O, 'error'));
  assert.equal(r.action, 'failed');
  assert.equal(r.next.wrongProduction, undefined);
  const capped = await rounds(voters(O, O, 'review'), voters(O, O, 'cap'));
  assert.deepEqual([capped.changed, capped.action], [false, 'deferred (spend cap in second round)']);
});

test('a split from before the second round existed is back in the queue once', () => {
  const d = base();
  const old = { ...d, [S.STAMP]: { by: S.SETTLER, boundTo: S.binding(d), verdict: 'split-kept-live', votes: { review: 1, other_production: 2 }, recheckAfter: new Date(NOW + 25 * 864e5).toISOString() } };
  assert.equal(S.whyNotRow(old, rowCtx(old)), null);
  assert.equal(S.queuedAgainSince(old), S.SECOND_ROUND_FROM);
  const done = { ...old, [S.STAMP]: { ...old[S.STAMP], round: 2, recheckAfter: undefined } };
  assert.equal(S.queuedAgainSince(done), null);
});

test('the vote is told a re-run review of an intact transfer belongs here (Oslo 2017, Variety and THR)', () => {
  const plain = S.buildPrompt(show, base(), []);
  const venue = S.buildPrompt(show, base(), [], { venueMismatch: 'Greenwich Theatre', venueInText: true });
  for (const p of [plain, venue]) {
    const note = p.indexOf('re-running its earlier review because the same staging has transferred');
    assert.ok(note > 0 && note < p.indexOf('Answer with one verdict:'), 'the note comes before the verdict list');
  }
  assert.ok(venue.includes('Greenwich Theatre'), 'the venue note is still there');
});

// BRO-10375: a review with an early-date waiver was a carve-out to the vote and unhandled to the daily sweep (Titanique
// nytg, The Lion King tour fanbolt, Dec 31 2026), so nothing ever ruled on it and the digest row returned.
test('an early-date waiver does not keep a doubted review from the vote, and a vote against it takes it down', async () => {
  const d = { ...base(), allowEarlyDate: true };
  d.contentVerification = { ...d.contentVerification, confidence: 'high' }; // so the waiver alone holds it
  assert.equal(rowCtx(d).promotion.reason, 'allow-early-date');
  assert.equal(S.whyNotRow(d, rowCtx(d)), null);
  const r = await S.settleRecord(d, {
    show, filePath: FP, explain: explainExclusion, voterCount: 3, now: NOW, prompt: () => 'p',
    castVote: async () => ['claude', 'openai', 'gemini'].map((model) => ({ model, verdict: 'other_production' })),
  });
  assert.equal(r.next.wrongProduction, true);
  assert.notEqual(explainExclusion(r.next, show, FP), null, 'the waiver does not put it back');
  assert.equal(require('../../scripts/lib/wrong-production-autoclear.js').shouldAutoClearWrongProduction(r.next, { classA: false }), false, 'nor does the rebuild');
});

test('an early-date waiver never hides a carve-out that explains the review: the vote leaves those alone', () => {
  const d = { ...base(), allowEarlyDate: true };
  const reason = (s, opts = {}) => cvWrongProductionPromotion(d, s, { cvLowButStrong: false, laneHolds: false, ...opts }).reason;
  const day = d.publishDate;
  const run = [{ openingDate: day, closingDate: day, startDate: day, endDate: day, start: day, end: day, venue: 'x' }];
  assert.equal(reason(show, { laneHolds: true }), 'lane');
  assert.equal(reason({ ...show, priorRuns: run }), 'prior-run');
  assert.equal(S.whyNotRow(d, { ...rowCtx(d), promotion: cvWrongProductionPromotion(d, show, { laneHolds: true }) }) === null, false);
});

test('every reason the rebuild gives for shipping a doubted review is either handled to the sweep or asked by the vote', () => {
  const promo = require('../../scripts/lib/cv-wrongproduction-promotion.js');
  for (const r of promo.NOT_HANDLED_REASONS) if (r !== 'already-flagged') assert.ok(S.ADVISORY_REASONS.has(r), r);
});

// BRO-10410: The Lives of Others (Little London Whispers). The stored text is a paywalled plot teaser, the headline prints
// "****", and three models called the teaser "not a review", which took a reader-submitted review down.
test('a rating the page prints shields a paywalled teaser from a "not a review" vote', () => {
  const d = { ...base(), url: 'https://littlelondonwhispers.substack.com/p/the-lives-of-others', outletId: 'littlelondonwhispers', fullText: 'It started life as a movie. To read the full review, subscribe. '.repeat(20),
    contentVerification: { isValid: false, wrongArticle: true, wrongProduction: false, articleType: 'preview', confidence: 'low' } };
  const act = (extra) => S.planRow({ ...d, ...extra }, { tally: unanimous('not_review'), articleDoubt: true, doubted: false, now: NOW }).action;
  assert.equal(act({}), 'flag-not-a-review', 'no rating: the vote stands');
  for (const src of ['page-rating-vote', 'headline-asterisk-stars']) assert.notEqual(act({ originalScore: '4/5 stars', originalScoreSource: src }), 'flag-not-a-review', src);
  for (const src of ['json-ld', 'text-pattern', 'numeric-stars']) assert.equal(act({ originalScore: '4/5 stars', originalScoreSource: src }), 'flag-not-a-review', src);
  assert.equal(act({ originalScore: '4/5 stars', originalScoreSource: 'page-rating-vote', originalScoreCleared: true }), 'flag-not-a-review');
});

// BRO-10370: Deadline prints a season of reviews on one page. The models read the top, which is about other shows.
test('a page longer than the models read is never hidden as "not a review"', () => {
  const d = { ...base(), url: 'https://deadline.com/feature/broadway-shows-2024-2025-season-1/', outletId: 'deadline', contentVerification: { isValid: false, wrongArticle: true, wrongProduction: false, articleType: 'listing', confidence: 'high' } };
  const act = (length) => S.planRow({ ...d, fullText: 'Deadline looks back at a season of openings. '.repeat(600).slice(0, length) }, { tally: unanimous('not_review'), articleDoubt: true, doubted: false, now: NOW });
  assert.equal(act(24000).action, 'flag-not-a-review');
  const cut = act(24001);
  assert.equal(cut.action, 'split-kept-live');
  assert.equal(cut.edits, undefined);
});

test('a review a person confirmed is never asked again whether it is one', () => {
  const d = { ...base(), url: 'https://example.com/p/jack', contentVerification: { isValid: false, wrongArticle: true, wrongProduction: false }, nonReviewManualClear: true };
  assert.equal(S.whyNotRow(d, { live: true, promotion: null, articleDoubt: true, now: NOW }), 'hand-cleared');
  // It may still cover another production: that question stays open, but "not a review" is no longer an answer that hides it.
  const doubted = { ...d, contentVerification: { ...d.contentVerification, wrongProduction: true } };
  assert.equal(S.whyNotRow(doubted, { live: true, promotion: { promote: false, reason: 'cv-advisory' }, articleDoubt: true, now: NOW }), null);
  const plan = (rec, verdict) => S.planRow(rec, { tally: unanimous(verdict), articleDoubt: true, doubted: true, now: NOW }).action;
  assert.equal(plan(doubted, 'not_review'), 'kept-live');
  assert.equal(plan({ ...doubted, nonReviewManualClear: undefined }, 'not_review'), 'flag-not-a-review', 'the hand clear is what keeps it');
  assert.equal(plan(doubted, 'other_production'), 'flag-wrong-production');
});
