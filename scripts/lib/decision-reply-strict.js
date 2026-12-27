'use strict';

/**
 * decision-reply-strict.js (BRO-7876, owner decision: Option A, Strict).
 *
 * The owner's "Yes, ship it" / "sounds good" on a DECISION or awaiting-owner card came back unclear,
 * because only a whole-message "yes" counted. This file reads those longer replies, strictly:
 *
 *   1. The old whole-message grammar (decision-reply.js PICK_RE / YES_RE) is untouched and runs first.
 *   2. A reply that does not OPEN like an owner's answer is never read here (session notes stay ignored).
 *   3. hard-stop: any condition, amount, limit, scope ("only for staging"), status report ("the deploy
 *      passed"), refusal, question or "A or B". Final: never approves, never sent to the model.
 *   4. hard-approve: the push gate's rules say yes AND every clause is on a short allow-list
 *      ("yes, ship it", "yes, option B", "approved, thanks"). Approves with no model.
 *   5. Anything else (the rules say yes but the words are not on the list, or the rules say gray) is
 *      gray: only the LLM judge may approve it, and an error, missing key or doubt asks again.
 *
 * Review findings on the first attempt (commit 958916cb4) that this closes: a status note "Yes, the deploy
 * passed" and conditions "Yes, $500 maximum" / "Yes, but only for staging" were hard-approve; a lowercase
 * "yes, b" picked the recommended option instead of B; a later "no, stop" fell back to an earlier "yes".
 * The author check (comment.user.id) lives in decision-reply.js findReplyComment.
 * Pure, no I/O (CLAUDE.md rule 15).
 */

// ESM without top-level await: require(esm) works on the engines floor (node >=22.12).
const { classifyOwnerReplyTier } = require('./owner-reply-classifier.mjs');

// How an owner's answer starts. Only a reply that opens like this is read by the tiers.
const OWNER_YES_OPENER_RE = /^(?:yes|yep|yup|yeah|ya|approved?|agreed?|lgtm|go(?:\s+ahead|\s+for\s+it|\s+with)?|do\s+it|ship\s+it|sounds?\s+(?:good|great|right|fine)|looks?\s+(?:good|great|right|fine)|that\s+works|works\s+for\s+me|let'?s\s+(?:do|go)|perfect|great|love\s+it|all\s+good|good\s+to\s+go|option\s+[a-z0-9])\b/i;
// Only these openers can make a reply a hard yes. A weak opener ("great", "sounds good") is at most gray.
const STRONG_YES_OPENER_RE = /^(?:yes|yep|yup|yeah|approved?|lgtm|go\s+ahead|go\s+for\s+it|do\s+it|ship\s+it)\b/i;

// Conditions, amounts, limits and scope: the push gate's stop words miss these ("Yes, $500 maximum").
const CONDITION_RE = /[0-9$%£€]|\b(?:but|only|just|except|unless|max(?:imum)?|min(?:imum)?|limit(?:ed|s)?|cap(?:ped|s)?|up\s+to|at\s+most|at\s+least|no\s+more\s+than|under|over|below|above|budget|staging|prod|production|test(?:ing)?|for\s+now|partial(?:ly)?|some|half|without|if|when|once|after|before|until|provided|assuming|as\s+long\s+as|instead|rather|though|although|however)\b/i;
// A status report that happens to start with "yes" is a session note, not an answer ("Yes, the deploy passed").
const STATUS_RE = /\b(?:passed|passes|failed|fails|failing|deployed|merged|landed|shipped|pushed|sent|published|released|done|finished|completed|fixed|verified|green|built|ran|running|went|was|were|has|have|had|already|is\s+live|now\s+live)\b/i;
// A refusal anywhere in the reply.
const REFUSAL_RE = /\b(?:no|nope|nah|stop|cancel|hold|wait|pause|don'?t|do\s+not|never\s*mind|nvm|not|reject(?:ed)?|declin(?:e|ed)|scratch\s+that|changed\s+my\s+mind)\b/i;
// A refusal in a LATER comment that the grammar otherwise ignores. Bare "not" is left out so a session
// note like "tests did not run" does not void the owner's earlier pick; every other refusal does.
const LATER_REFUSAL_RE = /\b(?:no|nope|nah|stop|cancel|hold\s+(?:off|on)|wait|pause|don'?t|do\s+not|not\s+(?:yet|now|approved)|never\s*mind|nvm|reject(?:ed)?|declin(?:e|ed)|scratch\s+that|changed\s+my\s+mind)\b/i;
// A pick needs ONE option: "both", "either", "A or B" or a question is never a yes.
const AMBIGUOUS_RE = /\?|\b(?:both|neither|either|none|all\s+of\s+them|the\s+other|or)\b/i;

// Every clause of a rule-only yes must be one of these. Anything longer goes to the judge.
const STRICT_CLAUSE_RE = /^(?:yes|yep|yup|yeah|approved?|lgtm|go\s+ahead|go\s+for\s+it|do\s+it|ship\s+it|please|yes\s+please|thanks|thank\s+you|sounds\s+good|looks\s+good|let'?s\s+do\s+it|option\s+[a-z0-9]|[a-z0-9]|go\s+with\s+(?:option\s+)?[a-z0-9]|(?:i\s+)?(?:pick|choose)\s+(?:option\s+)?[a-z0-9])$/i;

function normalize(text) {
  return String(text == null ? '' : text).replace(/[‘’ʼ]/g, "'").trim();
}

function clausesOf(text) {
  return normalize(text).split(/[\n\r.!;,:]+/).map((c) => c.trim()).filter(Boolean);
}

/** Every clause is on the allow-list and the reply opens with a strong yes. */
function passesStrictGuard(text) {
  const t = normalize(text);
  if (!STRONG_YES_OPENER_RE.test(t)) return false;
  const clauses = clausesOf(t);
  return clauses.length > 0 && clauses.every((c) => STRICT_CLAUSE_RE.test(c));
}

/**
 * Option letters the reply names, upper-cased, de-duplicated, plus whether a lone lowercase "a"
 * (article or option A?) makes it ambiguous. "option b", "go with b", "yes, b" all name B: a lowercase
 * letter is a pick, never silently replaced by the recommendation.
 * @returns {{keys: string[], ambiguous: boolean}}
 */
function namedOptions(text) {
  const t = normalize(text);
  const keys = new Set();
  let ambiguous = false;
  for (const m of t.matchAll(/\boption\s+([a-z0-9])\b/gi)) keys.add(m[1].toUpperCase());
  const rest = t.replace(/\boption\s+[a-z0-9]\b/gi, ' ');
  for (const clause of clausesOf(rest)) {
    // A whole clause that is one letter, or ends in "go with X" / "pick X", is a pick in any case.
    const whole = /^(?:(?:go\s+with|(?:i\s+)?(?:pick|choose))\s+)?([a-z0-9])$/i.exec(clause);
    if (whole) { keys.add(whole[1].toUpperCase()); continue; }
    for (const m of clause.matchAll(/(?:^|[^A-Za-z0-9'])([A-Za-z])(?![A-Za-z0-9'])/g)) {
      const ch = m[1];
      if (ch === 'I' || ch === 'i') continue; // the pronoun (a lowercase "i" is far more often the pronoun than an option)
      if (ch === 'a') { ambiguous = true; continue; } // the article, or option A: cannot tell
      keys.add(ch.toUpperCase());
    }
  }
  return { keys: [...keys], ambiguous };
}

/**
 * The tier of a reply that opens like an owner's answer, or null when only the old grammar decides.
 * @returns {null | 'hard-approve' | 'hard-stop' | 'gray'}
 */
function strictTier(text) {
  const t = normalize(text);
  if (!OWNER_YES_OPENER_RE.test(t)) return null;
  if (CONDITION_RE.test(t) || STATUS_RE.test(t) || REFUSAL_RE.test(t) || AMBIGUOUS_RE.test(t)) return 'hard-stop';
  let tier;
  try { tier = classifyOwnerReplyTier(t); } catch { return 'hard-stop'; }
  if (tier === 'hard-stop') return 'hard-stop';
  if (tier === 'hard-approve' && passesStrictGuard(t)) return 'hard-approve';
  return 'gray';
}

/** True when a comment the grammar ignores still takes back an earlier yes ("Actually, no, stop"). */
function isLaterRefusal(text) {
  return LATER_REFUSAL_RE.test(normalize(text));
}

module.exports = {
  AMBIGUOUS_RE, CONDITION_RE, LATER_REFUSAL_RE, OWNER_YES_OPENER_RE, REFUSAL_RE, STATUS_RE, STRICT_CLAUSE_RE, STRONG_YES_OPENER_RE,
  isLaterRefusal, namedOptions, passesStrictGuard, strictTier,
};
