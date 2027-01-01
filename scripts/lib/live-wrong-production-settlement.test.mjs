// BRO-10493: the model vote hid real reviews as "not a review" when all we had saved of the page was a login box, a
// paywall teaser or a row of share buttons, and never looked again once the full text arrived. The rest of the settler
// is pinned by tests/unit/settle-live-wrong-production.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
process.on('exit', require('./shows-json-fixture.js').useShowsFixture([]));
const S = require('./live-wrong-production-settlement.js');
const { explainExclusion } = require('./review-guards.js');
const { proseLength, isThinCopy } = require('./thin-copy.js');
const { mayShortCircuitCollected } = require('./url-corrected-refetch.js');
const { buildDisputePrompt } = require('./coverage-hole-settlement.js');

const NOW = Date.parse('2027-01-01T12:00:00Z');
const show = { id: 'six-tour-2022', title: 'SIX', openingDate: '2022-03-29', status: 'open', category: 'tour', market: 'tour', venue: 'North American Tour' };
const FP = '/tmp/thin-copy/six-tour-2022/channel3000--aaron-r-conklin.json';
const LOGIN_BOX = 'Aaron R. Conklin Contributing Writer Follow Aaron R. Conklin Close Get email notifications on {{subject}} daily! Your notification has been saved. There was a problem saving your notification. {{description}} Email notifications are only sent once a day, and only if there are new matching items. Save Manage followed notifications Close Followed notifications Please log in to use this feature Log In Don\'t have an account? Sign Up Today';
const SHARE_BUTTONS = 'Share this: Share on Facebook (Opens in new window) Facebook Share on Bluesky (Opens in new window) Bluesky Print (Opens in new window) Print Email a link to a friend (Opens in new window) Email Share on Reddit (Opens in new window) Reddit Share on X (Opens in new window) X '.repeat(4);
const ARTICLE = 'The six queens tear through an hour and a quarter of pop with real wit, and the band never lets up for a second. '.repeat(30);
const rec = (over = {}) => ({
  showId: show.id, outletId: 'channel3000', outlet: 'Channel 3000', criticName: 'Aaron R. Conklin', publishDate: '2023-08-07',
  url: 'https://www.channel3000.com/madison-magazine/six-was-a-girl-power-pop-concert-amped-to-10/article_0565a304.html',
  fullText: LOGIN_BOX, contentTier: 'truncated',
  contentVerification: { isValid: false, wrongArticle: true, wrongProduction: false, articleType: 'other', confidence: 'low', firstCheck: { modelConfidence: 'high' } },
  ...over,
});
const say = (...verdicts) => verdicts.map((verdict, i) => ({ model: ['claude', 'openai', 'gemini'][i], verdict }));
const NO = say('not_review', 'not_review', 'not_review');
const YES = say('review', 'review', 'review');
/** Settle with the given answers, one list per question asked. */
async function settle(d, ...rounds) {
  const prompts = [];
  const r = await S.settleRecord(d, {
    show, filePath: FP, explain: explainExclusion, voterCount: 3, articleDoubt: true, now: NOW, prompt: () => 'first question',
    castVote: async (p) => { prompts.push(p); return rounds[prompts.length - 1]; },
  });
  return { ...r, asked: prompts.length, prompts };
}
const hiddenRec = async (over) => {
  const d = (await settle(rec({ fullText: ARTICLE, ...over }), NO)).next;
  assert.equal(d.isNonReview, true);
  return d;
};

test('share buttons, a login box and a player are not prose', () => {
  assert.ok(SHARE_BUTTONS.length > 1000 && proseLength(SHARE_BUTTONS) < 20, String(proseLength(SHARE_BUTTONS)));
  assert.ok(proseLength(LOGIN_BOX) < 80);
  assert.equal(isThinCopy({ fullText: ARTICLE }), false);
  assert.equal(proseLength(ARTICLE), ARTICLE.trim().length, 'an article loses nothing');
  assert.equal(isThinCopy({ fullText: '' }), false, 'no text at all is another rule\'s question');
});

test('a share-button-only copy is not hidden by a unanimous "not a review" vote: it stays up and is fetched again', async () => {
  for (const fullText of [SHARE_BUTTONS, LOGIN_BOX]) {
    const d = rec({ fullText });
    const plan = S.planRow(d, { tally: S.tallyVotes(NO), articleDoubt: true, now: NOW });
    assert.equal(plan.edits, undefined, 'the vote alone hides nothing');
    for (const kind of [YES, say('not_review', 'review', 'not_review')]) {
      const r = await settle(d, NO, kind);
      assert.equal(r.action, 'thin-copy-kept');
      assert.notEqual(r.next.isNonReview, true);
      assert.notEqual(r.next.wrongProduction, true);
      assert.equal(r.next.needsRefetch, true);
      assert.equal(explainExclusion(r.next, show, FP), null);
      assert.ok(S.liveSettlement(r.next, NOW), 'not asked again about this copy');
    }
  }
});

test('a doubt about the production does not hide a thin copy either', async () => {
  const d = rec({ contentVerification: { isValid: false, wrongArticle: true, wrongProduction: true, confidence: 'low' } });
  const r = await settle(d, NO, YES);
  assert.equal(r.action, 'thin-copy-kept');
  assert.notEqual(r.next.wrongProduction, true);
});

test('an event page stays hidden however short it is, and a full text needs no second question', async () => {
  const event = await settle(rec({ url: 'https://laist.com/events/funny-girl', fullText: 'From April 2 through April 28. Ahmanson Theatre. $40 and up. More Info.' }), NO, NO);
  assert.equal(event.action, 'flag-not-a-review');
  assert.equal(event.next.isNonReview, true);
  assert.equal(S.votedHidden(event.next), null, 'answered: not asked again');
  const full = await settle(rec({ fullText: ARTICLE }), NO);
  assert.equal(full.asked, 1);
  assert.equal(full.action, 'flag-not-a-review');
  const unanswered = await settle(rec(), NO, say(null, null, 'not_review'));
  assert.equal(unanswered.action, 'failed');
  assert.notEqual(unanswered.next.isNonReview, true);
});

test('a file the vote hid is judged again once its text changes, and a real review comes back', async () => {
  const d = await hiddenRec();
  assert.equal(S.votedHidden(d), null, 'same text: settled');
  const refetched = { ...d, fullText: `${ARTICLE} And the encore brings the house down.` };
  assert.ok(S.votedHidden(refetched));
  const back = await settle(refetched, YES);
  assert.equal(back.action, 'released (kept-live)');
  assert.equal(back.next.isNonReview, false);
  assert.equal(back.next.nonReviewManualClear, true);
  assert.equal(explainExclusion(back.next, show, FP), null);
  assert.equal(back.next.approvedFixes.filter((f) => f.field === 'isNonReview').pop().newValue, false, 'the write guard keeps the clear');
  const still = await settle(refetched, NO);
  assert.equal(still.action, 'kept-hidden');
  assert.equal(still.next.isNonReview, true);
  assert.equal(S.votedHidden(still.next), null);
  // A vote that got no answer leaves it hidden and open.
  const failed = await settle(refetched, say(null, null, null));
  assert.equal(failed.next.isNonReview, true);
  assert.ok(S.votedHidden(failed.next));
  assert.equal(refetched.isNonReview, true, 'input not mutated');
});

test('a thin file hidden before the second question existed is asked it once', async () => {
  const d = { ...(await hiddenRec()), fullText: LOGIN_BOX };
  const old = S.applyPlan(rec(), { edits: { isNonReview: true, isNonReviewReason: d.isNonReviewReason }, stamp: { verdict: 'not_review', votes: { not_review: 3 }, by: S.SETTLER, boundTo: S.binding(rec()) } }, NOW - 864e5);
  assert.ok(S.votedHidden(old));
  const r = await settle(old, NO, YES);
  assert.equal(r.action, 'released (thin-copy-kept)');
  assert.equal(r.next.isNonReview, false);
  assert.equal(r.next.nonReviewManualClear, undefined, 'its full text is still to be judged');
  assert.equal((await settle(old, NO, NO)).action, 'kept-hidden');
});

test('a flag another writer or a person placed is never re-opened', async () => {
  const d = { ...(await hiddenRec()), fullText: `${ARTICLE} More.` };
  assert.equal(S.votedHidden({ ...d, isNonReviewReason: 'manual (not a review): a listing' }), null);
  assert.equal(S.votedHidden({ ...d, _locked: true }), null);
  assert.equal(S.votedHidden({ ...d, approvedFixes: [...d.approvedFixes, { fixId: 'bro-1', field: 'isNonReview', newValue: true, at: '2027-01-02' }] }), null);
});

test('the settler picks a re-opened file up, and the write guard keeps the release on disk', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thin-copy-'));
  try {
    const reviewDir = path.join(dir, 'review-texts');
    fs.mkdirSync(path.join(reviewDir, show.id), { recursive: true });
    const showsPath = path.join(dir, 'shows.json');
    fs.writeFileSync(showsPath, JSON.stringify({ shows: [show] }));
    const settled = await hiddenRec({ criticName: 'Settled' });
    const open = { ...(await hiddenRec()), fullText: `${ARTICLE} And the encore brings the house down.` };
    const file = path.join(reviewDir, show.id, 'channel3000--open.json');
    fs.writeFileSync(path.join(reviewDir, show.id, 'channel3000--settled.json'), JSON.stringify(settled));
    fs.writeFileSync(file, JSON.stringify(open));
    const { rows } = require('../settle-live-wrong-production.js').collectRows({ reviewDir, showsPath, now: NOW });
    assert.deepEqual(rows.map((r) => r.file), [`${show.id}/channel3000--open.json`]);
    assert.equal(rows[0].articleDoubt, true);
    const r = await settle(open, YES);
    require('./review-write-guard.js').safeWriteReview(file, r.next);
    const back = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(back.isNonReview, false);
    assert.equal(back.nonReviewManualClear, true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the collector fetches a thin copy the vote asked for, even one stored as complete', async () => {
  const kept = (await settle(rec({ contentTier: 'complete' }), NO, YES)).next;
  const flags = { isTruncated: false, hasGarbageText: false, datelessDateRetry: false, completeSkip: true, scoredSkip: true };
  assert.equal(mayShortCircuitCollected(kept, flags), false);
  assert.equal(mayShortCircuitCollected({ ...kept, needsRefetch: false }, flags), true, 'once');
  assert.equal(mayShortCircuitCollected({ ...kept, _locked: true }, flags), true);
  // The collector's earlier "already full" skip runs first and must let it through too (588 chars marked isFullReview).
  const src = fs.readFileSync(new URL('../collect-review-texts.js', import.meta.url), 'utf8');
  const skip = src.split('\n').find((l) => l.includes('data.isFullReview === true || data.textQuality'));
  assert.match(skip, /!awaitsFullCopy\(data\)/);
  // The fetch may bring the same teaser back: the question is open again later, not closed for good.
  assert.equal(S.liveSettlement(kept, NOW + (S.KEEP_RECHECK_DAYS + 1) * 864e5), null);
});

test('another city on a North American tour is this production', () => {
  assert.match(buildDisputePrompt(show, rec()), /Every city this tour plays is THIS production/);
  assert.match(buildDisputePrompt({ ...show, category: 'regional', venue: 'Goodman Theatre' }, rec()), /another city, year, tour/);
});

// The Fiddler on the Roof tour review on voxatl.org was hidden by the coverage-holes vote: one reader comment was all we had.
test('a thin file the coverage-holes vote hid is re-opened too, and that vote then leaves the copy alone', async () => {
  const C = require('./coverage-hole-settlement.js');
  const d = rec({ fullText: 'Henry says: You are right, the fiddler should have been on a roof! Reply.' });
  const hidden = C.applyPlan({ ...d }, C.planNeverScored({ cls: 'C' }, d, { tally: C.tallyVotes(NO), now: NOW }), NOW);
  assert.equal(hidden.isNonReview, true);
  const r = await settle(hidden, NO, YES);
  assert.equal(r.action, 'released (thin-copy-kept)');
  assert.equal(C.planNeverScored({ cls: 'C' }, r.next, { now: NOW }).action, 'waits-for-full-copy');
  assert.equal(C.planNeverScored({ cls: 'C' }, { ...r.next, fullText: ARTICLE }, { now: NOW }).action, 'vote');
  // A teaser set aside for the same critic's full review is not this vote's.
  assert.equal(S.votedHidden({ ...hidden, isNonReviewReason: 'auto (not a review): teaser linking to the same critic\'s full review counted here' }), null);
});

test('the scorer\'s own "not a review" on the same copy is lifted with the flag; one about the new text stands', async () => {
  const rejected = { rejectionReason: 'not_a_review', rejectedBy: 'ensemble-scoreability-check', rejectedAt: '2026-12-27T01:54:38.748Z', rejectionReasoning: 'x' };
  const d = { ...(await hiddenRec()), ...rejected, fullText: `${ARTICLE} And the encore.`, textFetchedAt: '2026-12-30T02:45:06.578Z' };
  assert.equal(explainExclusion(S.votedHidden(d).record, show, FP), null);
  const back = (await settle(d, YES)).next;
  assert.equal(back.rejectionReason, null);
  assert.equal(explainExclusion(back, show, FP), null);
  assert.equal((await settle(d, NO)).next.rejectionReason, 'not_a_review', 'kept hidden: nothing is lifted');
  assert.equal(S.votedHidden({ ...d, rejectedAt: '2026-12-31T00:00:00Z' }).record.rejectionReason, 'not_a_review');
  assert.equal(S.votedHidden({ ...d, rejectedBy: 'manual-triage-bro-71' }).record.rejectionReason, 'not_a_review');
});

test('the newest ruling counts whatever its place in the list, and a spent budget is not a failure', async () => {
  const d = { ...(await hiddenRec()), fullText: `${ARTICLE} More.` };
  assert.equal(S.votedHidden({ ...d, approvedFixes: [{ fixId: 'bro-1', field: 'isNonReview', newValue: true, at: '2027-01-02T00:00:00Z' }, ...d.approvedFixes] }), null);
  const capped = ['claude', 'openai', 'gemini'].map((model) => ({ model, verdict: null, error: 'spend cap reached' }));
  const r = await settle(rec(), NO, capped);
  assert.match(r.action, /^deferred/);
  assert.equal(r.changed, false);
});
