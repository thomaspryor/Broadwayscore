'use strict';
/**
 * nonreview-clear-vote.js (BRO-10200): a second opinion before a "not a review", wrong-show or wrong-production label comes off.
 *
 * The re-verify sweeps cleared the label on ONE model's "review/high". On Dec 29 2026 that model
 * passed 61 rows; asked the settlers' stricter question, other models said 12 were plainly not
 * reviews (an interview, a Tony eligibility report, quote round-ups) and split on 5 more. Of 184
 * rows cleared the same way before, 45 failed the same vote (41 were hidden again by later rules).
 *
 * The question and the voters are the ones the dispute settlers use (coverage-hole-settlement.js,
 * model-vote.js). The label comes off only when two or more models answer and all say "review";
 * when they disagree each sees the others' reasons and answers once more, as the settlers do.
 * Fewer answers means models were down: the row is left unstamped, so it is asked again.
 */
const { buildDisputePrompt, parseVerdict } = require('./coverage-hole-settlement');
const { siblingProductions, buildSecondRoundPrompt } = require('./held-out-settlement');

const MIN_ANSWERS = 2;
const MAX_USD = 10; // per run; a full 500-row backlog costs about $2

/** @returns {'confirmed'|'refused'|'split'|'unanswered'} */
function judgeClearVotes(votes) {
  const said = (votes || []).map((v) => v && v.verdict).filter(Boolean);
  if (said.length < MIN_ANSWERS) return 'unanswered';
  const reviews = said.filter((v) => v === 'review').length;
  if (reviews === said.length) return 'confirmed';
  return reviews === 0 ? 'refused' : 'split';
}

const tell = (votes) => votes.map((v) => `${v.model}=${v.verdict || 'no answer'}`).join(' ');

/**
 * @param {{maxUsd?:number, voters?:Array}} [opts] voters: injected in tests
 * @returns {(show:object, record:object, allShows:Array) => Promise<{outcome:string, detail:string}>}
 */
function createClearVoter({ maxUsd = MAX_USD, voters = null } = {}) {
  const { buildVoters, castVote } = require('./model-vote');
  let pool = voters;
  return async (show, record, allShows) => {
    if (!pool) pool = buildVoters({ maxUsd }).voters;
    if (pool.length < MIN_ANSWERS) return { outcome: 'unanswered', detail: `${pool.length} voter(s) have a key, ${MIN_ANSWERS} needed` };
    const prompt = buildDisputePrompt(show, record, { siblings: siblingProductions(show, allShows) });
    const first = await castVote(pool, prompt, parseVerdict);
    const outcome = judgeClearVotes(first);
    if (outcome !== 'split') return { outcome, detail: tell(first) };
    const second = await castVote(pool, buildSecondRoundPrompt(prompt, first), parseVerdict);
    // Every model that answered round one must answer again (as held-out-settlement.js does),
    // or a "not a review" that dropped out would turn into a yes.
    const settled = first.some((v, i) => v.verdict && !second[i].verdict) ? 'unanswered' : judgeClearVotes(second);
    return { outcome: settled === 'split' ? 'refused' : settled, detail: `${tell(first)}; second round ${tell(second)}` };
  };
}

/**
 * What a vote does to one row. A refusal lands on `safety`, so the sweep logs and stamps it.
 * @returns {'clear'|'keep'|'leave-queued'}
 */
function applyClearVote(vote, safety) {
  if (vote.outcome === 'confirmed') return 'clear';
  if (vote.outcome !== 'refused') return 'leave-queued';
  safety.safe = false;
  safety.refusals.push({ code: 'second-opinion', detail: `another model does not call this a review of this production (${vote.detail})` });
  return 'keep';
}

module.exports = { applyClearVote, judgeClearVotes, createClearVoter };
