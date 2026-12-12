/**
 * recheck-level.js — the three-level done rule for RECHECK-AFTER cards (BRO-8797, plan BRO-8774 step 3).
 *
 *   L1  close now: the card's own safe check (a red-then-green test or a safe VERIFY) is the
 *       whole proof, and the change is not in a scheduled job or an opening-night path.
 *   L2  close after the next real run of the named workflow (a scheduled job has to run on the fix).
 *   L3  needs a live event (an opening night, reviews landing, the owner's Mac or real users),
 *       or unfinished work the author named next to the stamp. Never closed by a timeout.
 *
 * One classifier, used by the nightly recheck (autonomous-recheck-core.js: a card stamped
 * `LEVEL: L1` whose words agree is due now, whatever its date) and by the BRO-8774 dry-run count.
 *
 * An explicit level on the stamp line (`RECHECK-AFTER: 2026-12-10 LEVEL: L2`) always wins.
 * Cards without one (every card stamped before BRO-8797) are read by command, then by the
 * words around the newest stamp and the description. The guess is for counting and routing
 * only: it never closes a card early on its own (earlyCloseAllowed needs the written level).
 *
 * PURE, no I/O. Takes the card's command and a strong/safe predicate from the caller so it
 * does not require autonomous-recheck-core.js (which requires this file).
 */

'use strict';

const { recheckStampBlockFromCard, parseRecheckLevel } = require('./recheck-stamp.js');

const LEVELS = Object.freeze(['L1', 'L2', 'L3']);

// Commands whose pass only means something after a scheduled job ran on the fix.
const SCHEDULED_CMD_RES = Object.freeze([
  /^node scripts\/recurrence-detector\.js\b/,
  /^node scripts\/check-alert-condition-absent\.js\b/,
  /^node scripts\/check-health-row-absent\.js\b/,
  /^node scripts\/check-workflow-run-status\.js\b/,
  /^node scripts\/spend-effect-check\.js\b/,
  /^node scripts\/check-attribution-gap-clear\.js\b/,
]);

// recurrence-detector classes that only recur when an outlet publishes or a show opens.
const LIVE_EVENT_CLASS_RE = /--check-class[= ](?:\S*missed-at-first-pass\S*|\S*opening-night\S*|\S*press-night\S*|\S*first-pass\S*)/i;

const LIVE_EVENT_RE = /search console|\bGSC\b|impressions|real [\w-]+ session|once (?:one|a page|the page) exists|announce|\bappears\b|window closes|opening[- ]night(?![\w-])|press[- ]night(?![\w-])|next (?:show )?open(?:ing|s)|first preview|embargo|reviews? (?:land|drop|arrive|publish|come in)|when reviews|owner'?s (?:mac|browser|phone|device)|mac browser|subscribers?\b|real (?:users?|visitors|traffic)|live traffic|tony (?:night|awards)/i;
// Unfinished work named next to the stamp: the check passing would not mean the card is done.
const UNFINISHED_RE = /\bblocked\b|\bremaining\b|\bremains\b|still (?:needs|pending|exits?|fails?|in ci|open)|\bneeds (?:a|an|the|owner|to|more|its)\b|\bnot yet\b|\bpending\b|\bLEFT:|\bcannot\b|\bcan't\b|\bcould not\b|\bcouldn't\b|\bunable\b|\bskipped\b|only arming|not (?:confirmed|verified|landed|done)|follow-?ups?\b|(?<![\w-])hand-?off(?![\w-]|\.\w)|\bnot doable\b|decision\b|\bTODO\b|needs rewriting|re-?collect|still (?:empty|missing)|\bNext:/i;
const SCHEDULED_RE = /\.ya?ml\b|\bnightly\b|\bcron\b|\bdaily\b|\bweekly\b|\bmonthly\b|next (?:scheduled |real )?run|tonight'?s (?:run|job)|\bscheduled\b|\bledger\b|\bstreak\b|\bspend\b|\bbilling\b|\bdigest\b|morning email|\bGiB\b|\broutine\b|after (?:\d+|a few|the next) (?:runs?|nights?|days?)|accumulat|backfill|\brotation\b|every \d+ min|\b\d+-day\b|\b\d+ (?:quiet )?days\b|\ba (?:week|day|few days)\b|\b\d+ (?:hours?|weeks?)\b|\bnext deploy|recrawl|\btomorrow\b|\b(?:mon|tues|wednes|thurs|fri|satur|sun)day\b|\bonce CI\b/i;

// Words around the newest stamp: the reason the author gave for waiting sits next to the date.
const CONTEXT_CHARS = 400;

function stampContext(card) {
  const block = recheckStampBlockFromCard(card);
  if (!block) return '';
  const i = block.search(/RECHECK-AFTER/i);
  const around = i < 0 ? block : block.slice(Math.max(0, i - CONTEXT_CHARS), i + CONTEXT_CHARS);
  // The description often carries the reason too (ship-check: a bare stamp comment hid
  // "needs opening night" in the notes). Reading more text only ever moves a card up a level.
  const notes = String((card && card.notes) || '').slice(0, 2000);
  return `${(card && card.name) || ''}\n${around}\n${notes}`;
}

/**
 * @param {object} card  mapped card ({ name, notes, outcome, comments })
 * @param {{ cmd?: string|null, isSafe?: (cmd:string)=>boolean }} o
 *   cmd: the card's own acceptance command (verifiabilityForCard(card).cmd)
 *   isSafe: the safe-check predicate (isSafeCheckCommand)
 * @returns {{ level: 'L1'|'L2'|'L3', reason: string, explicit: boolean }}
 */
function classifyRecheckLevel(card, { cmd = null, isSafe = () => false, ignoreExplicit = false } = {}) {
  const block = recheckStampBlockFromCard(card);
  const explicit = ignoreExplicit ? null : parseRecheckLevel(block);
  if (explicit) return { level: explicit, reason: 'level written on the stamp', explicit: true };
  const c = String(cmd || '').trim();
  const ctx = stampContext(card);
  if (LIVE_EVENT_CLASS_RE.test(c)) return { level: 'L3', reason: 'recurrence class waits on outlets publishing or a show opening', explicit: false };
  if (LIVE_EVENT_RE.test(ctx)) return { level: 'L3', reason: `waits on a live event ("${ctx.match(LIVE_EVENT_RE)[0]}")`, explicit: false };
  if (SCHEDULED_CMD_RES.some((re) => re.test(c))) return { level: 'L2', reason: 'its check reads the output of a scheduled job', explicit: false };
  if (SCHEDULED_RE.test(ctx)) return { level: 'L2', reason: `waits on a scheduled job ("${ctx.match(SCHEDULED_RE)[0]}")`, explicit: false };
  if (UNFINISHED_RE.test(ctx)) return { level: 'L3', reason: `unfinished work named next to the stamp ("${ctx.match(UNFINISHED_RE)[0]}"): needs a worker or an owner answer`, explicit: false };
  if (!c) return { level: 'L2', reason: 'no runnable check: needs a worker, cannot close on its own', explicit: false };
  if (!isSafe(c)) return { level: 'L2', reason: 'its check is not a safe command, so it cannot close on its own', explicit: false };
  return { level: 'L1', reason: 'its own safe check is the whole proof', explicit: false };
}

/**
 * The level for a card as the nightly recheck sees it. Lazy require: autonomous-recheck-core
 * requires this module, so the reverse require happens only at call time.
 */
function levelForCard(card) {
  const core = require('./autonomous-recheck-core.js');
  const { isSafeCheckCommand } = require('./verify-gate.js');
  const v = core.verifiabilityForCard(card);
  return { ...classifyRecheckLevel(card, { cmd: v.cmd || null, isSafe: isSafeCheckCommand }), cmd: v.cmd || null };
}

// Kill switch: RECHECK_L1_EARLY_DISABLED=true in the recheck's environment makes every card wait
// for its date again. RECHECK_AUTOCLOSE_DISABLED (repo variable) still stops every close.
function l1EarlyEnabled(env = process.env) {
  return env.RECHECK_L1_EARLY_DISABLED !== 'true';
}

/**
 * May this card be checked and closed BEFORE its RECHECK-AFTER date? Only when its author wrote
 * `LEVEL: L1` on the stamp AND the words around the stamp do not name a schedule, a live event or
 * unfinished work. Guessing L1 from wording alone failed open in review ("wait a week", "after the
 * next deploy" read as L1), so a card without the explicit level always waits for its date.
 * @param {object} card
 * @param {{cmd?:string|null, isSafe?:(c:string)=>boolean}} o  cmd: the command the close would run
 */
function earlyCloseAllowed(card, { cmd = null, isSafe = () => false } = {}) {
  if (!card || !l1EarlyEnabled()) return false;
  if (parseRecheckLevel(recheckStampBlockFromCard(card)) !== 'L1') return false;
  return classifyRecheckLevel(card, { cmd, isSafe, ignoreExplicit: true }).level === 'L1';
}

/**
 * linear-brain.js Done gate (advisory): a line when a card is closed before its RECHECK-AFTER date
 * and its level says the wait mattered (L2 or L3). null otherwise. Never blocks a close.
 */
function doneGateLevelWarning(card, now = Date.now()) {
  const { parseRecheckAfterFromCard } = require('./recheck-stamp.js');
  const due = parseRecheckAfterFromCard(card);
  if (due == null || due <= now) return null;
  const lv = levelForCard(card);
  if (lv.level === 'L1') return null;
  const day = new Date(due).toISOString().slice(0, 10);
  const what = lv.level === 'L2' ? 'a scheduled job still has to run on the fix' : 'a live event still has to happen';
  return `closing before its RECHECK-AFTER ${day}; it reads as ${lv.level}${lv.explicit ? ' (written on the stamp)' : ''}: ${what} (${lv.reason}). Close only with evidence that it did.`;
}

module.exports = { doneGateLevelWarning, LEVELS, classifyRecheckLevel, levelForCard, l1EarlyEnabled, earlyCloseAllowed, stampContext, SCHEDULED_RE, LIVE_EVENT_RE, UNFINISHED_RE };
