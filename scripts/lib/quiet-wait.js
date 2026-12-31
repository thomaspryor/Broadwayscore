'use strict';
/**
 * quiet-wait.js (BRO-10359): "needs 21 quiet days" is not a reason to park a finished fix.
 *
 * Owner, 2026-12-31: "We're not saying that a system has to wait a week before we can prove if it's better. That is
 * postponing." On 2026-12-30, 158 tickets sat on a date and about 100 of them only waited for days to pass. A fix is
 * proven the same day by replaying it on every past case. If the problem returns, the ticket comes back by itself:
 * recurrence-detector.js reopens a Done root-cause card on the next case, and digest-autofix.js files a returned digest
 * row with its history. So nothing has to stay open to watch for it.
 *
 * Read by prove-now-gate.js (refuses a new wait of this kind), parked-work-judge.js (hands old ones back),
 * recheck-reopen.js (a Done card is not "broken" because its quiet period still runs) and codex/daily-runner.js.
 * A real event ("the next opening", "the Sunday send", a third party) is not a quiet wait. QUIET_WAIT_ALLOWED=1 turns
 * the refusal and the hand-back off.
 */
const QUIET_WAIT_RE = new RegExp([
  String.raw`\b\d+\s+(?:more\s+)?(?:calendar\s+)?quiet\s+days?\b|\bquiet\s+(?:for\s+)?\d+\s*(?:h|hours?|d|days?)\b`,
  String.raw`\bneeds?\s+\d+\s*(?:days?|d)\b(?!\s+of\s+work)|\blast case \d+d ago, needs \d+`,
  String.raw`\b(?:passes|clears|resolves|counts\s+as\s+fixed)\s+(?:only\s+)?(?:once|after|when)\s+\d+\s*(?:quiet\s+)?(?:days?|hours?|h)\b`,
  String.raw`\b\d+\s*(?:days?|hours?|h)\s+(?:after|since)\s+(?:(?:the|this|that|its)\s+)?(?:land(?:ing|ed)?|fix|deploy|merge)\b`,
  String.raw`\b\d+\s*(?:days?|hours?|h)\s+(?:with|of)\s+no\s+(?:new\s+)?(?:fire|case|miss|alert|recurrence)`,
  String.raw`\b(?:quiet|soak)\s+(?:window|period)\b|\bstays?\s+(?:quiet|gone)\b|\bages?\s+out\b`,
  String.raw`\bfails?\s+only\s+on\s+time\b|\b\d+-day\s+(?:quiet|wait)\b`,
].join('|'), 'i');

/** A wait this short is the next scheduled run or the 48 h alert flap hold (alert-flap-close.js), which rounds up to day 3. */
const SHORT_WAIT_DAYS = 3;
const DAY_MS = 86400000;

/**
 * BRO-8774: the check a wait is for, when that check can only count quiet days. `recurrence-detector.js --check-class`
 * is the 21/28 day counter itself, so a report dated for it is a quiet wait whether or not its prose says so. On
 * 2026-12-31, 11 dated tickets were parked for it and passed every rule, because the prose named no clock or mentioned
 * "Mac logs" in passing. Reads the report's own last VERIFY:/recheck: command; a command quoted elsewhere is not it.
 */
// Any command counts as the later check (`test -f x`, `owner-judgment`), and a bold `**VERIFY:**` is still a check line.
const CHECK_LINE_RE = /(?<![\w-])(?:VERIFY(?:[ \t]*\([^)\n]*\))?|recheck)(?:\*\*)?:(?:\*\*)?[ \t]*`?([^\s`*][^\n`]*)/gi;
const CLOCK_CHECK_RE = /^node\s+scripts\/recurrence-detector\.js\s[^\n]*--check-class\b/;
// A first-pass miss class also needs a graded opening in its market (recurrence-detector.js), a real event.
const NEEDS_OPENING_RE = /--check-class[ \t=]+["']?(?:text-)?missed-at-first-pass\b/;
const isClockCheck = (report) => {
  const last = [...String(report || '').replace(/\\([_*`~-])/g, '$1').matchAll(CHECK_LINE_RE)].pop();
  return !!last && CLOCK_CHECK_RE.test(last[1]) && !NEEDS_OPENING_RE.test(last[1]);
};

const allowed = (env = process.env) => env.QUIET_WAIT_ALLOWED === '1';
const isQuietWaitText = (text) => QUIET_WAIT_RE.test(String(text || ''));

/** PURE. Is `untilMs` further off than a short wait allows? Counted in calendar days (UTC), the way stamps are read. */
const isLongWait = (untilMs, nowMs = Date.now()) => untilMs - Date.parse(`${new Date(nowMs).toISOString().slice(0, 10)}T00:00:00Z`) > SHORT_WAIT_DAYS * DAY_MS;

/** What our own checks print when nothing is wrong and only the calendar keeps them from passing. */
const ONLY_CLOCK_RES = [
  /TOO EARLY: ".*" is gone/, // check-health-row-absent.js; "not listed, but ... did not confirm" is no proof and stays a failure
  /FAIL: last case \d+d ago, needs \d+\b(?!\s*\(its alert)/, // recurrence-detector.js --check-class --quiet
  /had a new case \d+ day\(s\) ago \([\d-]+\); needs \d+ quiet days/, // the same, without --quiet
  /NO-OPPORTUNITY: /,
];
const HAD_A_CASE_RE = /FAIL: (?:last case \d+d ago|"[^"]*" had a new case)/;
/**
 * `closedMs`: when the card was closed. A case newer than that (the check prints its time) is a return, not a running
 * clock. Neither is a case when one of the two times is unknown: then nobody can say the problem has not come back.
 */
const failsOnlyOnClock = (output, closedMs = null) => {
  const text = String(output || '');
  if (!ONLY_CLOCK_RES.some((re) => re.test(text))) return false;
  if (!HAD_A_CASE_RE.test(text)) return true;
  const newest = Date.parse((/\(newest (\d{4}-\d\d-\d\dT[\d:.]+Z)\)/.exec(text) || [])[1]);
  return closedMs > 0 && newest <= closedMs;
};

/** Something is left to do or to happen besides days passing, so "only quiet days are left" is not true of this item. */
const MORE_THAN_DAYS_RE = /\b(?:dispatch|trigger|backfill|apply|publish|send|update|create|ask|investigate|re-?score|upload|enable|turn\s+on|next\s+opening|first\s+(?:opening|preview|performance|night)|press\s+night|broadcast)\b/i;
const isOnlyQuietDays = (item) => isQuietWaitText(item) && !MORE_THAN_DAYS_RE.test(String(item));

/** The one instruction, used by every card and refusal that used to say "pause for 21 days". */
const CLOSE_TODAY = 'Close it the same day: replay the change on every past case, put what it did to each in the report (CASES-COVERED, EFFECT with today\'s numbers), and close with PR-EVIDENCE. '
  + 'Do not pause it to see whether the problem stays away: a return puts it back in the queue by itself.';

module.exports = { QUIET_WAIT_RE, SHORT_WAIT_DAYS, isQuietWaitText, isClockCheck, isOnlyQuietDays, isLongWait, failsOnlyOnClock, allowed, CLOSE_TODAY };
