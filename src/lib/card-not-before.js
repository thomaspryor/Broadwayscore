'use strict';
/**
 * card-not-before.js — the prompt-free "check this again later" hold (BRO-7880).
 *
 * send_later / create_trigger put an approval prompt on the owner's phone on
 * every call (BRO-4236), so a session that wants a re-check tomorrow files an
 * ordinary Todo card with a `NOT-BEFORE: <ISO time>` line instead:
 *
 *   node scripts/linear-brain.js create "<title>" --dispatch --not-before 2026-11-21T01:40:00Z --notes "..."
 *
 * Every board picker asks notBeforeHoldReason() and leaves the card alone until
 * that time; after it the card is ordinary worker work. Pickers that honor it:
 * cloud-worker-pick.js skipReason (the cloud board worker, the Codex runner's
 * list and its claim-time re-check), linear-drain-parked.js
 * selectDrainCandidates (the Mac drain) and linear-next.js (refuses without
 * --force).
 *
 * The LATEST valid time wins, wherever its line is (appending a later line
 * pushes the check back; to bring it forward, edit the old line or dispatch
 * with linear-next.js --force). A line whose value does not parse is ignored,
 * so a typo can never hold a card forever; linear-brain.js validates the value
 * it writes. Lines inside fenced code blocks or blockquotes are examples, not
 * holds, and are skipped.
 */

// Tolerates bold markers, a list bullet, backticks and Linear's markdown
// escaping ("NOT\-BEFORE"). The value may be "2026-11-21 01:40Z" by hand.
const NOT_BEFORE_RE = /^[ \t]*(?:[-*+][ \t]+)?[*_`]*NOT\\?-BEFORE[*_`]*[ \t]*:[*_`\t ]*([0-9][^\s*_|`]*(?:[ \t]\d{2}:\d{2}[^\s*_|`]*)?)/gim;
// Date-only, or a date-time with an explicit zone (Z or +hh:mm). A zone-less
// date-time would be read in the machine's local zone, which differs between
// the Mac and CI, so it is refused at filing time.
const ACCEPTED_RE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))?$/i;

// First sentence of an answer line. No regex lookbehind: src/ ships to old Safari.
function firstSentence(text) {
  const m = String(text).match(/^[\s\S]*?[.!?;](?=\s)/);
  return (m ? m[0] : String(text)).trim();
}

// An own-words reply: its first sentence, unless a later sentence is itself a plain deferral
// ("Thanks! Not now, ask me in January"). A later sentence that merely mentions waiting inside an
// approval ("Approved, go ahead. Items not yet shipped can wait") is not read.
function firstSentenceOrDeferral(text) {
  const parts = String(text).split(/(?:[.!?;])\s+/).map((x) => x.trim()).filter(Boolean);
  const hit = parts.find((x) => DEFER_LEADING_RE.test(x) || /^(?:not now|not yet|ask (?:me )?again)\b/i.test(x));
  return hit || firstSentence(text);
}

function parseValue(raw) {
  const v = String(raw || '').trim().replace(/^(\d{4}-\d{2}-\d{2})[ \t]+(?=\d)/, '$1T');
  if (!ACCEPTED_RE.test(v)) return NaN;
  // Date.parse rolls 2026-02-30 over to March 2; refuse impossible days.
  const [y, mo, d] = v.slice(0, 10).split('-').map(Number);
  const day = new Date(Date.UTC(y, mo - 1, d));
  if (day.getUTCFullYear() !== y || day.getUTCMonth() !== mo - 1 || day.getUTCDate() !== d) return NaN;
  return Date.parse(v);
}

/** The description with fenced code blocks and blockquote lines blanked out. */
function stripQuoted(description) {
  const out = [];
  let fence = null;
  for (const line of String(description || '').split('\n')) {
    const m = line.match(/^[ \t]*(`{3,}|~{3,})/);
    if (fence) {
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length) fence = null;
      out.push('');
    } else if (m) {
      fence = m[1];
      out.push('');
    } else {
      out.push(/^[ \t]*>/.test(line) ? '' : line);
    }
  }
  return out.join('\n');
}

/** The card's hold time in ms (latest valid NOT-BEFORE line), or null when it has none. */
function parseNotBeforeMs(description) {
  let best = null;
  for (const m of stripQuoted(description).matchAll(NOT_BEFORE_RE)) {
    const t = parseValue(m[1]);
    if (Number.isFinite(t) && (best === null || t > best)) best = t;
  }
  return best;
}

/** 'not-before' while the card's NOT-BEFORE time is still ahead, else null. */
function notBeforeHoldReason(issue, nowMs = Date.now()) {
  const t = parseNotBeforeMs(issue && issue.description);
  return t !== null && nowMs < t ? 'not-before' : null;
}

/** Normalize a --not-before argument to an ISO-8601 UTC string; throws on anything ambiguous. */
function normalizeNotBefore(arg) {
  const t = parseValue(arg);
  if (!Number.isFinite(t)) {
    throw new Error(`--not-before needs a date (2026-11-21) or a date-time with a zone (2026-11-21T01:40:00Z or ...-05:00); got "${arg}"`);
  }
  return new Date(t).toISOString().replace('.000Z', 'Z');
}

/** The description line linear-brain.js writes. */
function notBeforeLine(iso) {
  return `NOT-BEFORE: ${iso}`;
}


// BRO-9669: an owner answer that DEFERS ("not now", "ask again in January") is not a go-ahead.
// BRO-6915: Tom tapped "not now, ask again ~Jan 18"; the owner-hold sweep read the answer as the
// end of the hold, released the card to a worker, and the worker re-asked him the next day.
// Only the decision itself is read (the text after "Owner decision (...):" up to the first
// sentence end, or a "Chose:" line), so quoted question text and later prose cannot trip it.
// A cue that defers wherever it sits in the decision clause, and cues that defer only when they
// lead it ("Defer to March", never "approved, ignore the deferred items" or "Chose: revisit the copy").
const DEFER_ANYWHERE_RE = /\b(?:not now|not yet|not right now|ask (?:me )?(?:again|once more)|(?:decide|answer|come back(?: to it)?) later)\b/i;
const DEFER_LEADING_RE = /^(?:option [a-z0-9]+\s*[-:.]\s*)?(?:(?:can|could|shall) we\s+|let'?s\s+|please\s+|i'?d\s+)?(?:defer\w*|postpone\w*|hold off|wait\b|revisit\b|later\b|park (?:it|this))/i;
const NEGATED_RE = /\b(?:do not|don'?t|no need to|never)\s+(?:\w+\s+){0,2}$/i;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const PROSE_DATE_RE = /\b(\d{4}-\d{2}-\d{2})\b|\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\b\.?(?:[ \t]+(\d{1,2})(?:st|nd|rd|th)?\b)?(?:,?[ \t]+(\d{4})\b)?/gi;
const ANSWER_HEAD_RE = /(?:owner decision(?:\*\*)?\s*\([^)\n]{0,200}\)\s*:|ANSWERED by the owner[^:\n]{0,120}:)\s*([^\n]*)/i;

/**
 * The decision clause of an owner answer: the "Chose:" line, else the text after an
 * "Owner decision (...):" or "ANSWERED by the owner ...:" header, to the first sentence end.
 */
function decisionClause(body) {
  const b = String(body || '').split('\n').filter((l) => !/^\s*>/.test(l)).join('\n');
  const chose = b.match(/^\s*Chose:\s*(.+)$/im);
  if (chose) {
    if (/^own words$/i.test(chose[1].trim())) {
      // Every quoted line is the owner's reply (a deferral can sit on line 2: "Thanks!" / "not now").
      const own = String(body || '').split('\n').filter((l) => /^\s*>/.test(l)).map((l) => l.replace(/^\s*>\s*/, '').trim()).filter(Boolean).join(' ');
      return firstSentenceOrDeferral(own);
    }
    return chose[1].trim();
  }
  const ownerAnswer = b.match(/^\s*(?:\*\*)?OWNER[ -]ANSWER(?:ED)?(?:\*\*)?\s*[:\u2013-]\s*(.+)$/im);
  if (ownerAnswer) return firstSentence(ownerAnswer[1]);
  const head = b.match(ANSWER_HEAD_RE);
  if (!head) return '';
  return firstSentence(head[1]);
}

function defers(clause) {
  const any = clause.match(DEFER_ANYWHERE_RE);
  if (any && !NEGATED_RE.test(clause.slice(0, any.index))) return true;
  return DEFER_LEADING_RE.test(clause);
}

/**
 * PURE. Does this owner answer defer the work instead of deciding it?
 * -> null (a real decision), or { untilMs } where untilMs is the latest date written in the
 * answer outside its header (UTC day start), or null when the answer names no date.
 */
function answerDeferral(body, { now = new Date() } = {}) {
  body = String(body || '').replace(/\\([\\`*_{}[\]()#+\-.!<>~|:])/g, '$1');
  // Abbreviation dots are not sentence endings (Jan. 18, Sept. 18).
  body = body.replace(/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sept?|Oct|Nov|Dec)\.(?=[ \t]+\d)/gi, '$1');
  const clause = decisionClause(body);
  if (!clause || !defers(clause)) return null;
  // The header's own "(answered ..., 2026-10-30 UTC)" stamp is when he answered, not a hold date.
  const header = body.match(/owner decision(?:\*\*)?\s*\(([^)\n]{0,200})\)/i);
  const stamped = header && header[1].match(/\b\d{4}-\d{2}-\d{2}\b/);
  const anchor = new Date(stamped ? parseValue(stamped[0]) : now);
  const anchorDay = Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth(), anchor.getUTCDate());
  const text = body.replace(/owner decision(?:\*\*)?\s*\([^)\n]{0,200}\)/ig, '');
  const inferredSources = [clause, ...text.split(/(?:[.!?;]\s+|\n)/)
    .map((s) => s.replace(/^\s*>\s*/, '').trim())
    .filter((s) => DEFER_LEADING_RE.test(s) || /^(?:not now|not yet|ask (?:me )?again)\b/i.test(s))];
  let best = null;
  for (const m of text.matchAll(PROSE_DATE_RE)) {
    if (!m[1] && !m[4] && !inferredSources.some((s) => s.includes(m[0]))) continue;
    // Yearless dates mean the next occurrence relative to the answer, never the sweep.
    if (!m[1] && !m[3] && !m[4] && !/(?:until|in|for|to|after|around|about|by|again|~)\s*$/i.test(text.slice(0, m.index))) continue;
    let iso = m[1];
    if (!iso) {
      const month = MONTHS.indexOf(m[2].slice(0, 3).toLowerCase()) + 1;
      const day = Number(m[3] || 1);
      let year = Number(m[4] || anchor.getUTCFullYear());
      if (!m[4] && Date.UTC(year, month - 1, day) < anchorDay) year++;
      iso = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
    const t = parseValue(iso);
    if (Number.isFinite(t) && (best === null || t > best)) best = t;
  }
  return { untilMs: best };
}

/** Only extend a card's explicit hold; keep its question, labels and state intact. */
function deferralPatch(description, deferral) {
  const until = deferral && deferral.untilMs;
  if (!Number.isFinite(until) || (parseNotBeforeMs(description) || 0) >= until) return {};
  return { description: `${String(description || '').trimEnd()}\n\n${notBeforeLine(new Date(until).toISOString())}` };
}

module.exports = { deferralPatch, answerDeferral, decisionClause, parseNotBeforeMs, notBeforeHoldReason, normalizeNotBefore, notBeforeLine, NOT_BEFORE_RE };
