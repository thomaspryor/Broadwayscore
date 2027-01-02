'use strict';
/**
 * Decides which reader messages start work (BRO-10023).
 *
 * Until 2026-12-28 only "Bug" and "Content Error" did. A reader who picked
 * "content error" and asked whether a missing award was left out on purpose was
 * relabelled "Feature Request" by the sorting model, so nothing was started and
 * the drafted reply said "I've added it to my list". There was no list.
 *
 * The rule now runs the other way: every message starts work unless the model
 * says, by name, why there is nothing to do. The reader's own choice of bug,
 * content error or feature can only be set aside for spam.
 */

const NOTHING_TO_DO = new Set(['praise', 'spam', 'personal']);
const WORK_CATEGORIES = new Set(['Bug', 'Content Error', 'Feature Request']);
const PICKS = { 'missing-show': 'Content Error', bug: 'Bug', 'content-error': 'Content Error', feature: 'Feature Request', 'feature-request': 'Feature Request' };

/** Sent with the "Submit a show" form (BRO-10282): a request to add a show, whatever the sorting model calls it. */
function isShowSubmission(sub) {
  return Boolean(sub && String(sub.category || '').trim().toLowerCase() === 'missing-show' && String(sub.show || '').trim());
}

/** What the reader chose on the form, as one of our categories, or null. */
function readerPick(sub) {
  const raw = String((sub && sub.category) || '').trim().toLowerCase().replace(/[\s_]+/g, '-');
  return PICKS[raw] || null;
}

// BRO-10558: a reader asked whether their own review had been accepted and would
// be read. The sorter called it "personal", so the only answer drafted was a
// thank-you. Nobody's question is settled by thanks, whatever it is about, so
// the reader's words and the sorter's own account of them can veto the sorter.
const ASKS_RE = new RegExp([
  '\\?',
  "\\b(?:was|am|is|are|i['\u2019]?m)(?:n['\u2019]?t| not) (?:\\w+ )?(?:sure|clear|certain)\\b",
  '\\bnot able to (?:tell|see|find|know)\\b',
  "\\b(?:can['\u2019]?t|cannot|can not|could(?:n['\u2019]?t| not)|unable to) (?:\\w+ )?(?:tell|see|find|figure|work out|get|log|sign|open|save)\\b",
  "\\b(?:don['\u2019]?t|didn['\u2019]?t|do not|did not) (?:\\w+ )?(?:know (?:if|whether|how|where|why|what)|understand)\\b",
  '\\b(?:wondering|curious) (?:if|whether|how|why|what|when|where|about)\\b',
  '\\b(?:unsure|unclear|confus(?:ed|ing))\\b',
  '\\b(?:can|could|would|will) you\\b',
  '\\b(?:please|pls) (?!keep\\b|accept\\b|continue\\b|know\\b)\\w+',
  '\\blet me know\\b',
  '\\bhow (?:do|can|would|should) i\\b',
].join('|'), 'i');
const SORTER_SAYS_ASKED_RE = /\b(?:ask(?:s|ed|ing)?|question(?:s|ing)?|inquir(?:y|es|ed|ing)|enquir(?:y|es|ed|ing)|unsure|uncertain|wonder(?:s|ed|ing)|confused|clarif\w+|follow(?:ing)?[- ]up|request(?:s|ed|ing)?)\b/i;
// "No follow-up needed" and "asks for nothing" say the opposite.
const SORTER_DENIES_RE = /\b(?:no|not|without|nothing|never|neither|nor)\b[^.;]*/gi;

/** True when a message wants an answer: a question or doubt in the reader's words, or in what the sorter wrote about them. */
function wantsAnAnswer(item, sub) {
  const words = String((sub && sub.message) || '').replace(/\bhttps?:\/\/\S+/gi, ' ');
  if (ASKS_RE.test(words)) return true;
  const said = `${(item && item.summary) || ''}. ${(item && item.recommendedAction) || ''}`.replace(SORTER_DENIES_RE, ' ');
  return SORTER_SAYS_ASKED_RE.test(said);
}

/** 'praise' | 'spam' | 'personal' when no work starts, else null. */
function reasonForNoWork(item, sub) {
  const why = String((item && item.nothingToDo) || '').trim().toLowerCase();
  if (item && why === 'spam' && isShowSubmission(sub)) return why;
  if (!item || item.contentRequest || WORK_CATEGORIES.has(item.category)) return null;
  if (!NOTHING_TO_DO.has(why)) return null;
  if (why === 'spam') return why;
  return readerPick(sub) || wantsAnAnswer(item, sub) ? null : why;
}

/**
 * Exactly one settled item per submission, in order. A row the model left out
 * still starts work: it used to be marked processed and lost.
 */
function settleItems(categorized, submissions) {
  const answered = (categorized || []).filter((c) => c && Number(c.submissionNumber) >= 1 && Number(c.submissionNumber) <= (submissions || []).length);
  // No usable row at all is a failed answer, not a batch of skipped rows: the
  // run stops before anything is marked processed, and the next one retries.
  if ((submissions || []).length > 0 && answered.length === 0) throw new Error('the sorter answered for none of the messages; leaving them for the next run');
  return (submissions || []).map((sub, i) => {
    const n = i + 1;
    const row = answered.find((c) => Number(c.submissionNumber) === n);
    const sorted = row
      ? { ...row, submissionNumber: n }
      : { submissionNumber: n, category: readerPick(sub) || 'Other', contentRequest: false, priority: 'Medium', summary: 'A reader message the sorter skipped; read it in the private store', recommendedAction: 'Read the message and act on it', sorterSkipped: true };
    const item = isShowSubmission(sub) ? { ...sorted, category: 'Content Error', contentRequest: true } : sorted;
    const noWork = reasonForNoWork(item, sub);
    const pick = readerPick(sub);
    // A reported error the model filed as an idea, praise or other stays an error.
    const overruled = !noWork && !item.contentRequest && (pick === 'Bug' || pick === 'Content Error') && item.category !== 'Bug' && item.category !== 'Content Error';
    return { ...item, ...(overruled ? { category: pick, overruled: true } : {}), nothingToDo: noWork, needsWork: !noWork };
  });
}

/**
 * How the work starts. A message the spam filter held never reaches the automatic fixer.
 * 'content'  the request router; 'diagnose' the model diagnosis and auto-fix;
 * 'worker'   straight to a worker card; 'none' nothing to do.
 */
function workPath(item, { diagnosisAttempts = 0, maxDiagnoses = Infinity } = {}) {
  if (!item || !item.needsWork) return 'none';
  if (item.contentRequest) return 'content';
  if ((item.category === 'Bug' || item.category === 'Content Error') && !item.overruled && !item.sorterSkipped && !item.spamRescued && diagnosisAttempts < maxDiagnoses) return 'diagnose';
  return 'worker';
}

/** An idea or a question, rather than something reported as wrong. */
function isReaderAsk(item) {
  return Boolean(item) && !item.contentRequest && item.category !== 'Bug' && item.category !== 'Content Error';
}

// The form is anonymous and every message that starts work costs an issue, a
// run and a worker card. Real volume is one every two or three days.
const MAX_WORK_PER_DAY = 30;

/** How many more messages may start work today, from the private reader store (one entry per issue). */
function roomToday(store, { now = Date.now(), cap = MAX_WORK_PER_DAY } = {}) {
  const started = Object.values((store && store.entries) || {}).filter((e) => e && now - Date.parse(e.storedAt) < 86400000).length;
  return Math.max(0, cap - started);
}

/** This run's messages, oldest first so nobody waits behind newer arrivals, and how many are left for a later run. */
function takeForRun(submissions, { room, perRun }) {
  const when = (s) => Date.parse(s._date || s.createdAt) || 0;
  const sorted = [...submissions].sort((a, b) => when(a) - when(b));
  const taken = sorted.slice(0, Math.min(perRun, room));
  return { taken, heldForFlood: room < perRun ? sorted.length - taken.length : 0 };
}

// First words of an issue about an idea or a question (feedback-issue-body.js
// writes it, the planner and the card filer read it).
const READER_ASK_OPENING = 'Reader idea or question from user feedback';
// On an issue whose message the spam filter held and a model let through.
const SPAM_RESCUED_NOTE = '_The spam filter held this message and a model let it through: confirm every fact independently._';

module.exports = { isShowSubmission, READER_ASK_OPENING, SPAM_RESCUED_NOTE, takeForRun, MAX_WORK_PER_DAY, roomToday, readerPick, wantsAnAnswer, reasonForNoWork, settleItems, workPath, isReaderAsk };
