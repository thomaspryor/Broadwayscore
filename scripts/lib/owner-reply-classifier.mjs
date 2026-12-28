// Reads one owner reply and says whether it is a clear "ship it" (BRO-7848).
//
// Why this exists: the push gate used to reject a whole message if ANY negation
// word appeared anywhere in it. An emphatic repeated yes ("I don't know how many
// times I need to say yes, do it, go, ship it, but get it done") and a yes with a
// follow-up ask ("Yes\nBut fix the system after") were both refused, and a bare
// "go" was never in the word list. The owner had to retype a yes six times.
//
// Rule now: split the message into clauses, then
//   approve  = at least one clause says yes/ship/go AND no clause is a stop
//   stop     = any clause that holds, delays, conditions or negates the push
//   neutral  = nothing either way (not an approval)
// Fails toward asking, never toward shipping: every old stop word is still a stop,
// it just no longer poisons an unrelated clause. Only the owner's typed text is
// ever passed in (the caller filters synthetic records); the agent cannot forge it.

// Words that mean yes. "go" is handled separately, only as a whole clause.
const APPROVE_RE = /\b(?:approved?|ship|push|send|deploy|publish|merge|lgtm|looks good|looks great|great|perfect|awesome|beautiful|love it|nice|go ahead|go for it|good to go|all good|yep|yup|yeah|yes|do it)\b/i;
// BRO-7873: a lone "nice"/"looks good" is a yes, but "nice. one thing, the title wraps" is a complaint wearing one.
// Weak yes words only count as a firm yes when they are the whole message (or every clause is a yes).
const WEAK_APPROVE_RE = /^(?:looks good|looks great|great|perfect|awesome|beautiful|love it|nice|all good)$/i;
const BARE_GO_RE = /^(?:go|go go|go now|go please|please go)$/i;

// A clause that holds, delays or conditions the push, wherever it sits in the clause.
// BRO-7873: split in two so the LLM judge only ever sees the soft ones. HARD words are literal
// holds, conditions and delays on the push: final, never sent to a model. SOFT words are
// complaints, requests for more to look at or "fix X" asides: a person reads those better than a list.
// A clause stops the push if either list matches, so classifyOwnerReply behaves exactly as before.
const HARD_STOP_WORDS = 'hold|wait|stop|cancel|pause|nah|nope|no|except|unless|first|before|until|once|later|hang on|not yet|not sure|never mind|one sec|tomorrow|tonight|if|when|assuming|provided|pending|as long as|soon|eventually|after|afterwards|next|week|weeks|month|monday|tuesday|wednesday|thursday|friday|saturday|sunday|hours?|lunch|kidding|tmrw|nvm';
const SOFT_STOP_WORDS = 'although|though|rather|instead|revisit|let me|need to see|want to see|look again|another look|check|show me|send me|also|broken|wrong|off|bug|bugs|issues?|problems?|bad|ugly|not working';
const HARD_STOP_RE = new RegExp(`\\b(?:${HARD_STOP_WORDS})\\b`, 'i');
const SOFT_STOP_RE = new RegExp(`\\b(?:${SOFT_STOP_WORDS})\\b`, 'i');
// fix/change/redo is a stop ("looks good, fix the padding first") unless the clause
// defers it AFTER the verb ("fix the system so it's less annoying after").
const CHANGE_VERB_RE = /\b(?:fix|change|redo|rework|tweak|make|adjust|update|resize|move|add|remove|replace|bigger|smaller)\b/i;
const DEFERRAL_AFTER_VERB_RE = /\b(?:fix|change|redo|rework|tweak|make|adjust|update|resize|move|add|remove|replace|bigger|smaller)\b[^]*\b(?:after|afterwards|afterward|later|next|separately|follow-?up)\b/i;
// "later"/"once"/"until"/"first"/"before"/"instead" are stops, except inside a deferred change request.
const DEFERRABLE_STOP_RE = /\b(?:later|once|until|first|before|instead|rather|after|afterwards|afterward|next|soon)\b/i;

// A negation aimed at the push itself: "don't ship", "do not push it yet", "I said don't do it".
const NEGATOR_RE = /\b(?:don'?t|do not|didn'?t|did not|never|not|shouldn'?t|cant|can'?t|cannot|wouldn'?t|won'?t)\b/i;
// Any of these anywhere in a clause stops it: "don't.", "ship it, NOT", "yes but not the header", "cannot ship".
// "never" is not here: "I never have to fall into this trap again" is not a stop (negatesPush covers "never ship").
const HARD_NEGATOR_RE = /\b(?:don'?t|do not|dont|didn'?t|did not|not|shouldn'?t|cant|can'?t|cannot|wouldn'?t|won'?t|nor|neither)\b/i;
// The one idiom a frustrated owner types next to a yes: "I don't know how many times I need to say yes".
const FRUSTRATION_IDIOM_RE = /\b(?:don'?t|do not|dont)\s+know\s+how\s+(?:many|often|much|long)\b/gi;
// BRO-9170: "yes. And please don't ask me again to reply yes because of some annoying" was read as a stop.
// Stripped only when nothing pushable follows: the end of the clause, "to reply/say/type yes", or a plain
// connective. "don't ask me to ship it" keeps its "don't" (no "again"), and "don't ask me again to push"
// is not followed by any of these, so both still stop.
const ASK_AGAIN_IDIOM_RE = /\b(?:don'?t|do not|dont)\s+(?:ever\s+)?ask\s+me\s+(?:again|anymore|any more)(?:\s+to\s+(?:reply|say|type|write|confirm)\s+(?:yes|it|that))?(?=\s*$|\s+(?:because|since|for|please|ok|okay|thanks)\b)/gi;
// BRO-9170: "make them go live" is a yes, not a change request. Rewritten per clause, before every check, so
// the change verb "make" does not fire; "go live" itself is not a yes word ("can we go live" is a question).
const GO_LIVE_IDIOM_RE = /\b(?:make|let)\s+(?:it|them|this|these|those|the\s+pages?|the\s+site)\s+go\s+live\b/gi;
// BRO-9818: this exact card label is a shipping instruction, not a request to change the design.
const MAKE_IT_LIVE_RE = /^make\s+it\s+live$/i;
const ACTION_RE = /^(?:ship|push|deploy|land|merge|send|publish|release|it|this|that|them|yet|do)$/i;

function splitClauses(text) {
  return String(text)
    .split(/[\n\r.!?;,]+|\b(?:but|however|then)\b/i)
    .map(c => c.replace(/^[\s"'“”()-]+|[\s"'“”()-]+$/g, '').replace(GO_LIVE_IDIOM_RE, 'go live').replace(MAKE_IT_LIVE_RE, 'ship it'))
    .filter(Boolean);
}

function negatesPush(clause) {
  const toks = clause.toLowerCase().replace(/[^\p{L}\p{N}'\s]/gu, ' ').split(/\s+/).filter(Boolean);
  for (let i = 0; i < toks.length; i++) {
    // "do not" is two tokens; test the pair as well as the single word.
    const here = toks[i] === 'do' && toks[i + 1] === 'not' ? 'do not' : toks[i];
    if (!NEGATOR_RE.test(here)) continue;
    const start = i + (here === 'do not' ? 2 : 1);
    const window = toks.slice(start, start + 3);
    // "not approved", "don't ship it": a negation right before the push or any yes-word.
    if (window.some(t => ACTION_RE.test(t)) || APPROVE_RE.test(window.join(' '))) return true;
  }
  return false;
}

/** @returns {'hard'|'soft'|null} how this clause holds back the push, if it does. */
export function stopKind(clause) {
  const deferred = DEFERRAL_AFTER_VERB_RE.test(clause);
  let probe = clause;
  if (deferred) probe = probe.replace(new RegExp(DEFERRABLE_STOP_RE.source, 'gi'), ' ');
  probe = probe.replace(FRUSTRATION_IDIOM_RE, ' ').replace(ASK_AGAIN_IDIOM_RE, ' ');
  if (HARD_STOP_RE.test(probe) || HARD_NEGATOR_RE.test(probe) || negatesPush(probe)) return 'hard';
  if (CHANGE_VERB_RE.test(clause) && !deferred) return 'soft';
  return SOFT_STOP_RE.test(probe) ? 'soft' : null;
}

export function isStopClause(clause) {
  return stopKind(clause) !== null;
}

export function isApproveClause(clause) {
  return APPROVE_RE.test(clause) || BARE_GO_RE.test(clause.trim());
}

// BRO-9220: "Yes. But also, you had sent those screenshots before when I said yes. I get hit with this annoying ask..."
// was refused because the owner's commentary after a clear yes carried time words ("before", "when"). When the FIRST
// sentence is a firm yes on its own, the rest is read by a narrower rule: a tail clause only stops the push if it holds,
// conditions, delays, negates or asks for a change. Time words alone ("later", "once CI passes", "after I look") still stop,
// unless the clause looks back ("sent", "said", "had", "already", "again") and has no push word or change verb.
// Only past-reference words are neutralised. once/after/later/next/soon stay stops: "Once you've sent the screenshots" is a condition.
const TAIL_TIME_RE = /\b(?:before|when|earlier|previously)\b/gi;
const TAIL_LOOKBACK_RE = /\b(?:sent|said|told|asked|had|already|again|earlier|previously|last time|every time|keep|kept)\b/i;
const TAIL_PUSH_RE = /\b(?:ship|push|deploy|land|merge|publish|release|go live|live|do it|go)\b/i;
// "I don't want to be asked", "I don't like this": a feeling, not a hold. Only when the clause has no push word or change verb.
const FEELING_NEGATION_RE = /\b(?:don'?t|do not|dont)\s+(?:really\s+)?(?:want|like|enjoy|understand|get|see why|think I should)\b/gi;

function tailStopKind(clause) {
  const pushy = TAIL_PUSH_RE.test(clause) || CHANGE_VERB_RE.test(clause);
  let probe = clause;
  if (!pushy) probe = probe.replace(FEELING_NEGATION_RE, ' ');
  if (/^also$/i.test(clause.trim())) return null; // "But also, ...": a connective, the next clause carries the content
  if (!pushy && TAIL_LOOKBACK_RE.test(probe)) probe = probe.replace(TAIL_TIME_RE, ' ');
  return stopKind(probe) ?? (pushy && CHANGE_VERB_RE.test(clause) && !DEFERRAL_AFTER_VERB_RE.test(clause) ? 'soft' : null);
}

/** First sentence (a terminator followed by whitespace or the end, so "v1.2" and "e.g." do not split) and the rest. */
function splitFirstSentence(text) {
  const m = /^([^]*?[.!?\n])(?=\s|$)/.exec(text.trim());
  if (!m) return null;
  return { first: m[1], terminator: m[1].slice(-1), rest: text.trim().slice(m[1].length).trim() };
}

/** @returns {'approve'|'hard-stop'|null} a firm leading yes followed by commentary the narrower tail rule does not stop. */
const ASK_PROCESS_RE = /\b(?:ask(?:s|ed|ing)?|permission|approv(?:e|al|als)|(?:say|said|saying|reply|replied|type|typed)\s+(?:yes|it)|screenshots?|sessions?|tokens?|annoy(?:ed|ing)?|frustrat\w*|repeat(?:ed|edly)?|again|every\s+time|keep\s+(?:getting|asking)|slows?\s+(?:down|things)|burns?)\b/i;
function leadingYesTail(text) {
  const parts = splitFirstSentence(text);
  if (!parts || !parts.rest || parts.terminator === '?') return null;
  const firstClauses = splitClauses(parts.first);
  if (!firstClauses.length || firstClauses.some(isStopClause)) return null;
  const strong = firstClauses.some((c) => isApproveClause(c) && !WEAK_APPROVE_RE.test(c.trim()) && !isOnlyWeakYes(c));
  if (!strong || firstClauses.some((c) => !isApproveClause(c))) return null;
  // The tail must be about the ask itself (being asked again, the screenshots, the cost of it). A tail that critiques the
  // change ("the old one was better", "I don't want this") is never swallowed: those fall back to stop / the judge.
  if (!parts.rest.split(/(?<=[.!?\n])\s+/).every((sent) => !sent.trim() || ASK_PROCESS_RE.test(sent))) return null;
  const tail = splitClauses(parts.rest);
  return tail.every((c) => tailStopKind(c) === null) ? 'approve' : null;
}

/** @returns {'approve'|'stop'|'neutral'} */
export function classifyOwnerReply(text) {
  if (!text || typeof text !== 'string') return 'neutral';
  // iPhone keyboards type curly apostrophes: "don’t" must read as "don't".
  const norm = text.replace(/[\u2018\u2019\u02BC]/g, "'");
  const clauses = splitClauses(norm);
  if (clauses.some(isStopClause)) return leadingYesTail(norm) ? 'approve' : 'stop';
  return clauses.some(isApproveClause) ? 'approve' : 'neutral';
}

/**
 * BRO-7873: how much of the decision the rules own.
 *   hard-approve  the rules already say yes: no model needed
 *   hard-stop     a literal hold, condition, delay or negation: final, the model never sees it
 *   gray          no stop word beyond soft complaints or asks (or no yes either way): the judge may read it
 * Everything here is derived from the same clauses as classifyOwnerReply, so the two cannot disagree
 * about what counts as a hard stop.
 * @returns {'hard-approve'|'hard-stop'|'gray'}
 */
export function classifyOwnerReplyTier(text) {
  if (!text || typeof text !== 'string' || !text.trim()) return 'hard-stop';
  const norm = text.replace(/[\u2018\u2019\u02BC]/g, "'");
  const clauses = splitClauses(norm);
  const kinds = clauses.map(stopKind);
  if (leadingYesTail(norm)) return 'hard-approve';
  if (kinds.includes('hard')) return 'hard-stop';
  if (kinds.includes('soft')) return 'gray';
  if (!clauses.some(isApproveClause)) return 'gray';
  // Only weak yes words, plus clauses that are not yes at all: let the judge read the rest.
  const strong = clauses.some(c => isApproveClause(c) && !WEAK_APPROVE_RE.test(c.trim()) && !isOnlyWeakYes(c));
  if (!strong && clauses.some(c => !isApproveClause(c))) return 'gray';
  return 'hard-approve';
}

function isOnlyWeakYes(clause) {
  // "looks great" / "love it" inside a longer clause still carries only weak yes words.
  const m = clause.match(APPROVE_RE);
  return !!m && WEAK_APPROVE_RE.test(m[0].trim()) && !BARE_GO_RE.test(clause.trim());
}

// BRO-9366 follow-up: a whole message that only complains about being asked again (no yes, no hold, no critique).
// CLOSED vocabulary rule, so anything unexpected fails closed: remove the ask phrase itself ("asked me again to approve
// things to go live"), then every remaining word must be on a short list of pronouns, filler and repetition words.
// Any content word (a noun about the change, a condition, "revised", "second one", "header") makes it false.
const ASK_PHRASE_RE = /\b(?:ask(?:s|ed|ing)?|approv(?:e|ed|ing|al|als)|permission)\b(?:\s+(?:me|you|for))?(?:\s+again)?(?:\s+to)?(?:\s+(?:approve|sign off|say yes|tap|ok))?(?:\s+(?:things|this|it|stuff|everything|them|changes|anything))?(?:\s+to\s+(?:go\s+live|ship|land|push))?/gi;
const PROCESS_FIX_RE = /\b(?:fix|stop|change|solve|sort out)\s+(?:this|that|the|these)?\s*(?:pattern|asking|asks?|process|habit|loop)\b/gi;
const COMPLAINT_FILLER_WORDS = new Set(('i i\'ve i\'m ive im me my you you\'ve your we us it it\'s its this that the a an so and or ' +
  'why how what do does did doing have has had having am is are was were be been being get gets got getting keep keeps kept ' +
  'still seems seem feels feel like even just really seriously constantly repeatedly always often usually sometimes ' +
  'every each time times twice once again already at least more than many much several multiple lot lots ' +
  'one two three four five six ten too also over ugh come on').split(/\s+/));
const ACK_ONLY_RE = /^\s*(?:ok(?:ay)?|k|thanks|thank you|thx|ty|got it|great|cool|perfect|nice|👍|🙏)[\s.!,👍🙏]*(?:thanks|thank you)?[\s.!]*$/i;
/** True for a whole message that is only a thank-you / acknowledgement. */
export function isAckOnly(text) { return typeof text === 'string' && ACK_ONLY_RE.test(text.replace(/[\u2018\u2019\u02BC]/g, "'")); }
/**
 * True for a whole message that only complains about being asked to approve (BRO-9366, Dec 19: the owner tapped
 * "Yes, go live", then wrote "I get asked to approve things to go live at least twice ... Why", and the gate read only
 * that last message and asked a third time). It must name the asking AND a repetition, and nothing else.
 */
export function isAskOnlyComplaint(text) {
  if (!text || typeof text !== 'string') return false;
  const norm = text.replace(/[\u2018\u2019\u02BC]/g, "'").toLowerCase().trim();
  if (!norm || !/\b(?:ask(?:s|ed|ing)?|approv\w*)\b/.test(norm)) return false;
  if (!/\b(?:again|twice|times|every time|keep|kept|already|before|repeatedly|constantly|\d+)\b/.test(norm)) return false;
  // The owner is the one being asked ("I get asked", "why do you keep asking"), never an instruction to ask again.
  if (!/\b(?:why|get|gets|got|getting|being|been|am|was|keep|keeps|kept|still)\b[^.?!]{0,20}?\bask/.test(norm)) return false;
  // "before" counts only when it ends a clause ("fixed this before,"), never as a condition ("before you approve").
  const rest = norm.replace(PROCESS_FIX_RE, ' ').replace(ASK_PHRASE_RE, ' ').replace(/\bbefore\b(?=\s*(?:[,.;!?]|$))/g, ' ');
  const words = rest.split(/[^a-z0-9']+/).filter(Boolean);
  return words.every((w) => COMPLAINT_FILLER_WORDS.has(w) || /^\d+$/.test(w));
}

// BRO-9739: a whole message that only asks where things stand ("Can I send the email yet?"). A short list of WHOLE
// phrasings, not a word list: a word list also spelled doubts ("Does this have to go live now?", "Is this ready?", "Are you
// going to push this?"), and skipping one of those would push against the owner's wish. Anything else stays a barrier.
// "ready", "done", "already", "should" and asking permission to push are left out on purpose.
const IT = '(?:it|this|that)';
const WENT_OUT = '(?:live|deployed|pushed|landed|shipped|published)';
const STATUS_QUESTION_RES = [
  '(?:can|could|may) (?:i|we) (?:now )?send (?:out )?(?:the |my |this )?(?:e-?mails?|newsletter)(?: out)?(?: now| yet| today)*',
  `is ${IT} ${WENT_OUT}(?: yet| now)?`,
  `has ${IT} (?:been ${WENT_OUT}|${WENT_OUT}|gone live)(?: yet)?`,
  `did ${IT} (?:deploy|land|go live|go through)(?: yet)?`,
  `when (?:will|does) ${IT} (?:be|go) live`,
  `how long (?:will|does) ${IT} take(?: to (?:deploy|land|go live))?`,
  `why (?:isn't|hasn't) ${IT} (?:been )?${WENT_OUT} yet`,
].map((p) => new RegExp(`^(?:(?:ok|okay|thanks),? )?${p}$`));
/** True for a whole message that is only status questions: neither a yes nor a no to an earlier ask. */
export function isStatusQuestionOnly(text) {
  if (typeof text !== 'string') return false;
  const norm = text.replace(/[\u2018\u2019\u02BC]/g, "'").toLowerCase().replace(/\s+/g, ' ').trim();
  if (!norm.endsWith('?')) return false;
  const questions = norm.split('?').map((q) => q.trim()).filter(Boolean);
  return questions.length > 0 && questions.every((q) => STATUS_QUESTION_RES.some((re) => re.test(q)));
}

export const _STOP_WORD_LISTS = { HARD_STOP_WORDS, SOFT_STOP_WORDS };
