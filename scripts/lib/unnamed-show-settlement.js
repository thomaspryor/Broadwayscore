'use strict';
/**
 * unnamed-show-settlement.js (BRO-9409): the pure half of the settler for LIVE reviews whose text never names the
 * show (the opening-night checklist's fulltext-mentions-show check).
 *
 * Why: that check used to end in an alert for a person ("may be about a different show"), and the deadline-draft
 * email asked the owner to look (One Day at the Garrick, Dec 15 2026: The Stage's review names the novel, the cast and
 * the director but never prints "One Day", because the headline was not in the saved text). Owner 2026-12-15: nothing
 * waits for a person; disputes are settled by the models we already run (2026-12-13). So the same Claude/OpenAI/Gemini
 * question the other dispute settlers ask (coverage-hole-settlement.js buildDisputePrompt) settles it:
 *
 *   review (every model that answered, 2+)   -> it is a review of this show: stamped, and the check accepts it
 *   other_production (every model, 2+)      -> flag wrongProduction=true (approvedFixes entries bound to the body)
 *   anything else (split, not_review, mixed) -> safe default: keep it live (what the site shows today), final for this
 *                                              text: asking the same models the same question again only brings the row
 *                                              back every two weeks (Dec 31 2026)
 *   no quorum                                -> a failure; the check keeps reporting it until a vote lands
 *
 * A second kind of row (`unscored`): a review that is not hidden but carries showNotMentioned, so the scorer skips it and
 * it never reaches the page. Same question, and a unanimous "review" also lifts the mark. No permanent clear marker is
 * written: the setters (evaluateShowMentionGuard, the collector's keyword gate) read this stamp, which only speaks for
 * the text the models judged. If another writer puts the mark back on the same text, it is lifted again without a new
 * vote. Anything else leaves the mark where it is.
 *
 * Every verdict is bound to the url + body judged (approved-fix-flag.js), so a refetched body re-opens the question.
 * Pure (CLAUDE.md §15): scripts/settle-unnamed-show-reviews.js reads files and casts votes.
 *
 * lane-exempt: this pure module never sees a lane review. Its only caller (scripts/settle-unnamed-show-reviews.js
 * collectRows) skips any row where laneBypasses(d, 'wrongProduction', show) holds, before a vote is cast.
 */
const { approvedFixBinding } = require('./approved-fix-flag');
const { voteMayFlag } = require('./approved-fix-writer-guards');
const { tallyVotes, parseVerdict, buildDisputePrompt, MAX_TEXT_CHARS } = require('./coverage-hole-settlement');

const STAMP = 'showMentionSettlement';
const SETTLER = 'unnamed-show-settler';
const MAX_FAILURES = 3;
const READ_BEFORE_STAMPED = 14000; // what the models were shown when a stamp carries no `read` (before Dec 31 2026)

function binding(d) {
  const b = approvedFixBinding(d);
  return `${b.url}|${b.contentHash}`;
}

/** The live verdict, or null (none, judged other content, or a failure). */
function liveSettlement(d) {
  const s = d && d[STAMP];
  if (!s || typeof s !== 'object' || !s.verdict) return null;
  if (s.boundTo !== binding(d)) return null;
  return s;
}

/** Consecutive failed attempts on the current body. */
function failureCount(d) {
  const s = d && d[STAMP];
  if (!s || s.verdict || s.boundTo !== binding(d)) return 0;
  return Number(s.failures) || 0;
}

/**
 * Does a settled vote answer the fulltext-mentions-show check for this record? True for a kept-live verdict
 * (review, or the safe default after a split). An other_production verdict flags the review, which takes it off the
 * site, so the check never sees it shipped.
 */
function settledAsThisShow(d) {
  const s = liveSettlement(d);
  return !!s && s.verdict !== 'other_production' && s.verdict !== 'kept-unscored';
}

/** The models agreed that exactly this text reviews this show, so a missing title is not evidence of a wrong page. */
function votedThisShow(d) {
  const s = liveSettlement(d);
  return !!s && s.verdict === 'review';
}

/**
 * The text a "review" vote stands for, or null. While scoring, fullText may hold a trimmed copy and __preTrimFullText
 * the saved body (llm-scoring/index.ts). Only the part the prompt showed the models (stamp.read): an unread tail is not vouched for.
 */
function votedTextOf(d) {
  const saved = d && typeof d.__preTrimFullText === 'string' ? { ...d, fullText: d.__preTrimFullText } : d;
  return votedThisShow(saved) ? String(saved.fullText || '').slice(0, saved[STAMP].read || READ_BEFORE_STAMPED) : null;
}

function stampOf(d, fields, now) {
  return { ...fields, by: SETTLER, boundTo: binding(d), read: MAX_TEXT_CHARS, at: new Date(now).toISOString() };
}

/**
 * The decision for one row once the vote is in.
 * @param {object} d review record
 * @param {object|null} tally tallyVotes() output; null asks for a vote
 */
function planRow(d, { tally = null, now = Date.now(), unscored = false } = {}) {
  if (!tally) return { action: 'vote', needsVote: true };
  if (tally.outcome === 'no-quorum') {
    return { action: 'failed', stamp: stampOf(d, { verdict: null, failures: failureCount(d) + 1, answered: tally.answered }, now) };
  }
  const votes = tally.counts || {};
  const unanimous = tally.outcome === 'decided' && votes[tally.verdict] === tally.answered;
  if (unanimous && tally.verdict === 'review') {
    if (unscored) {
      return {
        action: 'mark-lifted',
        edits: { showNotMentioned: false },
        reason: 'model vote: a review of this production that never prints its title',
        stamp: stampOf(d, { verdict: 'review', votes }, now), votes,
      };
    }
    return { action: 'confirmed-this-show', stamp: stampOf(d, { verdict: 'review', votes }, now) };
  }
  // BRO-10503: unless a fix made by hand for this text says it belongs here.
  if (unanimous && tally.verdict === 'other_production' && voteMayFlag(d, 'wrongProduction')) {
    return {
      action: 'flag-wrong-production',
      // lane-guarded: collectRows (settle-unnamed-show-reviews.js) skips any row where laneBypasses holds; a lane row never reaches here
      edits: { wrongProduction: true, wrongProductionReason: 'BRO-9409 model vote: the text never names the show and reviews a different production' },
      stamp: stampOf(d, { verdict: 'other_production', votes }, now),
      votes,
    };
  }
  if (unscored) return { action: 'mark-kept', stamp: stampOf(d, { verdict: 'kept-unscored', votes, reason: 'models did not all agree it reviews this production; stays unscored' }, now) };
  // Split, or a unanimous not_review (a different question with its own guards): keep today's site.
  return { action: 'kept-live', stamp: stampOf(d, { verdict: 'kept-live', votes, reason: 'models did not all agree it is another production; kept live (safe default)' }, now) };
}

/** Apply a plan to a record (mutates and returns it). Flags are recorded as approvedFixes bound to the body judged. */
function applyPlan(d, plan, now = Date.now()) {
  for (const [k, v] of Object.entries(plan.edits || {})) d[k] = v;
  if (plan.edits && plan.edits.wrongProduction === true) require('./review-write-guard').invalidateWrongProductionAutoClear(d);
  if (plan.edits) {
    const at = new Date(now).toISOString();
    const boundTo = approvedFixBinding(d);
    const entries = Object.entries(plan.edits).map(([field, newValue]) => ({
      fixId: `${SETTLER}-${at.slice(0, 10)}`, field, newValue, at, by: SETTLER,
      reason: plan.reason || 'model vote: a review of a different production', ...(plan.votes ? { votes: plan.votes } : {}), boundTo,
    }));
    d.approvedFixes = [...(Array.isArray(d.approvedFixes) ? d.approvedFixes : []), ...entries];
  }
  if (plan.stamp) d[STAMP] = plan.stamp;
  return d;
}

/**
 * Settle one record. `castVote(prompt)` returns [{ model, verdict }]. Returns { action, next, changed, votes }; the
 * input is not mutated. A flag is re-checked with `explain` (explainExclusion): if the review is still live after it,
 * the attempt counts as a failure and nothing else is written.
 */
async function settleRecord(d, { show, filePath, explain, castVote, prompt, voterCount, now = Date.now(), unscored = false }) {
  // Under two voters no vote can reach quorum. Write nothing: a missing key must not burn the failure budget and park
  // the row for good once the keys are back (the caller reports it).
  if (!(voterCount >= 2)) return { action: 'skipped (fewer than 2 voters)', changed: false, next: d, votes: [] };
  const votes = await castVote(prompt());
  const plan = planRow(d, { tally: tallyVotes(votes), now, unscored });
  let next = applyPlan(JSON.parse(JSON.stringify(d)), plan, now);
  // The caller only votes on included reviews, so an exclusion after the flag is the flag's doing.
  if (plan.action === 'flag-wrong-production' && explain(next, show, filePath) === null) {
    next = applyPlan(JSON.parse(JSON.stringify(d)), planRow(d, { tally: { outcome: 'no-quorum', answered: 0 }, now }), now);
    return { action: 'flag-ineffective (still live)', changed: true, next, votes };
  }
  return { action: plan.action, changed: JSON.stringify(next) !== JSON.stringify(d), next, votes };
}

/**
 * One link saved twice: a copy flagged as another show or production, and the copy the site shows. The flag and the live
 * review contradict each other, and only a vote on the live copy's own text settles whether it belongs. Returns the live copies.
 * @param {{filename, data}} flagged
 * @param {Array<{filename, filePath, data}>} saved every readable file of the show
 * @param {(data, filePath) => boolean} isLive
 */
function liveCopiesOf(flagged, saved, isLive) {
  const { canonicalizeUrlForDedup } = require('./review-guards');
  const d = flagged.data;
  const url = canonicalizeUrlForDedup(d.url);
  if (!url || (d.wrongProduction !== true && d.wrongShow !== true)) return [];
  return saved.filter((s) => s.filename !== flagged.filename && canonicalizeUrlForDedup(s.data.url) === url
    && String(s.data.fullText || '').trim() && isLive(s.data, s.filePath));
}

/**
 * Shown on no page because its text never names the show, and for no other reason. Two gates ask for the title: the
 * showNotMentioned mark (is-scoreable.js), and the text check that takes a review with several other titles for a junk
 * page (content-quality.js, through selectScorableText). A "review" vote answers both.
 */
function isUnscoredForMark(d, show, filePath, isScoreable = require('./is-scoreable').isScoreable) {
  if (!d || !String(d.fullText || '').trim()) return false;
  if (d.assignedScore != null || (d.llmScore && d.llmScore.score != null) || d.originalScoreNormalized != null) return false;
  if (d.showNotMentioned === true) return !isScoreable(d, show, filePath) && isScoreable({ ...d, showNotMentioned: false }, show, filePath);
  if (!isScoreable(d, show, filePath)) return false;
  const { selectScorableText } = require('./scorable-text');
  const opts = { showTitle: show && show.title };
  return !selectScorableText(d, opts) && !!selectScorableText({ ...d, [STAMP]: { verdict: 'review', boundTo: binding(d), read: MAX_TEXT_CHARS } }, opts);
}

/** The vote prompt: the shared dispute question, plus why it is being asked. */
function buildPrompt(show, d, siblings, { flaggedCopy = false } = {}) {
  const base = buildDisputePrompt(show, d, { siblings });
  if (flaggedCopy) return base;
  const note = [
    '',
    'Note: the saved text never prints the show\'s title (headlines are often not saved). Judge from what it describes:',
    'the source material, cast, creative team, venue and city. Answer "other_production" only when it clearly covers',
    'a different show or staging.',
  ].join('\n');
  const at = base.indexOf('\nAnswer with one verdict:');
  return at === -1 ? base + note : base.slice(0, at) + note + base.slice(at);
}

module.exports = {
  STAMP, SETTLER, MAX_FAILURES,
  binding, liveSettlement, failureCount, settledAsThisShow, votedThisShow, votedTextOf, liveCopiesOf, isUnscoredForMark, planRow, applyPlan, settleRecord, buildPrompt, tallyVotes, parseVerdict,
};
