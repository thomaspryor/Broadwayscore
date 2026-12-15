'use strict';

/**
 * welcome-series.js (BRO-9316): who gets which getting-started email, and when.
 *
 * The owner-approved plan ("take five", Dec 14 2026) replaces the one-time
 * welcome (welcome-email.js) with a short series that depends on what a new
 * account actually did:
 *
 *   Path A  rated 3+ shows          welcome: Scorecard peek
 *   Path B  rated 1-2 shows         welcome: their ratings next to the critics
 *   Path C  saved To See, no rating welcome: their To See list, prices
 *   Path D  marked Seen, no stars   welcome: empty star rows for those shows
 *   Path E  nothing saved, viewed   welcome: those shows, one-tap Save
 *   Path F  nothing at all          welcome: find the last show they saw
 *
 * Steps: welcome, then a plain "quick question" note from Tom on day 2, then
 * on day 10 either the Scorecard (raters who added something since) or news
 * on shows a path-E account looked at. Owner rules (Dec 14):
 *   - raters and savers (A-D) get the welcome the next evening; E and F
 *     within the hour of signing up (they may still be deciding);
 *   - never a guess: every show named is one they rated, saved or viewed;
 *   - at most one series email a day; the 6pm sends move off Sunday (the
 *     roundup), Thursday (show updates) and Broadway opening-night days;
 *     they are deferred, never skipped;
 *   - 6pm in the reader's time zone, Eastern when unknown;
 *   - 1 account in 5 is a control group for 12 weeks (old welcome only).
 *
 * Pure functions only, so the unit tests run the real decisions (CLAUDE.md
 * §15). The sender is scripts/send-welcome-series.js.
 */

const crypto = require('crypto');

// ── THE ON/OFF SWITCH ──────────────────────────────────────────────────────
// null = OFF: the series sends nothing to readers (test copies to the owner
// still work). To switch on, set the current UTC time; only accounts created
// at or after it enter the series. The holdout window starts here too.
// Tom switched it on Dec 15 2026 (decision card, 14:05 UTC). Set ahead of the land
// so no account gets both the old welcome and this one while the land runs.
const SERIES_SEND_FROM = '2026-12-15T16:00:00Z';

const HOLDOUT_PERCENT = 20;
const HOLDOUT_WEEKS = 12;
const SEND_HOUR_LOCAL = 18;
const DEFAULT_TZ = 'America/New_York';
/** Sunday = roundup, Thursday = show updates (BRO-9318). 0 = Sunday. */
const QUIET_WEEKDAYS = new Set([0, 4]);
/** A due email that could not go out within this many hours is recorded as missed. */
const SEND_WINDOW_HOURS = 12;
/** Minimum gap between two series emails to one person. */
const MIN_GAP_HOURS = 20;
/** Path is read from what the account did in its first hour. */
const CLASSIFY_AFTER_MINUTES = 60;

const STEPS = ['welcome', 'note', 'day10'];
const RATER_PATHS = new Set(['A', 'B', 'C', 'D']);

/**
 * @param {{rated:number, seenNoStars:number, want:number, viewed:number}} a
 *   rated: distinct shows with a star rating; seenNoStars: shows marked Seen
 *   without stars (seen_unrated rows or unrated diary rows); want: To See
 *   saves; viewed: distinct show pages viewed while signed in.
 */
function classifyPath(a) {
  const rated = a.rated || 0;
  if (rated >= 3) return 'A';
  if (rated >= 1) return 'B';
  // Seen beats To See: a Seen show is one step from a rating and the Scorecard.
  if ((a.seenNoStars || 0) > 0) return 'D';
  if ((a.want || 0) > 0) return 'C';
  if ((a.viewed || 0) > 0) return 'E';
  return 'F';
}

/** Stable 1-in-5 control group by account id. */
function isHoldout(userId, percent = HOLDOUT_PERCENT) {
  const h = crypto.createHash('sha256').update(`welcome-series:${userId}`).digest();
  return h.readUInt32BE(0) % 100 < percent;
}

/** Control group runs for HOLDOUT_WEEKS after the switch-on time. */
function inHoldoutWindow(createdAt, sendFrom = SERIES_SEND_FROM) {
  if (!sendFrom) return false;
  const end = new Date(sendFrom).getTime() + HOLDOUT_WEEKS * 7 * 864e5;
  return new Date(createdAt).getTime() < end;
}

function validTz(tz) {
  if (!tz || typeof tz !== 'string') return DEFAULT_TZ;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return tz; } catch { return DEFAULT_TZ; }
}

/** {y, m, d, hour, minute, weekday} of an instant in a time zone. */
function localParts(date, tz) {
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone: validTz(tz), year: 'numeric', month: 'numeric', day: 'numeric',
    hour: 'numeric', minute: 'numeric', hourCycle: 'h23', weekday: 'short',
  });
  const p = Object.fromEntries(f.formatToParts(new Date(date)).map(x => [x.type, x.value]));
  const wd = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday);
  return { y: +p.year, m: +p.month, d: +p.day, hour: +p.hour, minute: +p.minute, weekday: wd };
}

/** YYYY-MM-DD of an instant in a time zone. */
function localDate(date, tz) {
  const p = localParts(date, tz);
  return `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`;
}

/** The UTC instant of a local wall-clock time (handles DST by re-checking the offset). */
function zonedTime(y, m, d, hour, tz) {
  let guess = Date.UTC(y, m - 1, d, hour, 0, 0);
  for (let i = 0; i < 3; i++) {
    const p = localParts(guess, tz);
    const asUtc = Date.UTC(p.y, p.m - 1, p.d, p.hour, p.minute);
    const want = Date.UTC(y, m - 1, d, hour, 0);
    if (asUtc === want) break;
    guess += want - asUtc;
  }
  return new Date(guess);
}

/** 6pm local, `days` calendar days after the local date of `from`. */
function eveningAfter(from, days, tz) {
  const p = localParts(from, tz);
  const base = new Date(Date.UTC(p.y, p.m - 1, p.d + days));
  return zonedTime(base.getUTCFullYear(), base.getUTCMonth() + 1, base.getUTCDate(), SEND_HOUR_LOCAL, tz);
}

/**
 * When a step first becomes due, before deferral.
 * welcome: E/F one hour after sign-up; A-D the next evening.
 * note: the second evening (and never before the day after the welcome).
 * day10: the tenth evening.
 */
function baseDueAt(step, path, createdAt, tz) {
  const created = new Date(createdAt);
  if (step === 'welcome') {
    if (path === 'E' || path === 'F') return new Date(created.getTime() + CLASSIFY_AFTER_MINUTES * 60e3);
    return eveningAfter(created, 1, tz);
  }
  if (step === 'note') return eveningAfter(created, 2, tz);
  if (step === 'day10') return eveningAfter(created, 10, tz);
  throw new Error(`Unknown step ${step}`);
}

/**
 * Push an evening send off quiet days (Sunday, Thursday, a Broadway opening
 * night) and to at least MIN_GAP_HOURS after the last series email. Deferred,
 * never skipped. The within-the-hour welcome (E/F) is a reply to the sign-up
 * itself and is only held by the gap rule.
 * @param {Date} due
 * @param {{tz?:string, openingDays?:Set<string>, lastSentAt?:Date|null, evening?:boolean}} o
 */
function deferDue(due, { tz, openingDays = new Set(), lastSentAt = null, evening = true } = {}) {
  let at = new Date(due);
  for (let i = 0; i < 14; i++) {
    const p = localParts(at, tz);
    const nyDay = localDate(at, DEFAULT_TZ);
    const tooSoon = lastSentAt && at.getTime() - new Date(lastSentAt).getTime() < MIN_GAP_HOURS * 3600e3;
    const quiet = evening && (QUIET_WEEKDAYS.has(p.weekday) || openingDays.has(nyDay));
    if (!tooSoon && !quiet) return at;
    if (!evening && tooSoon) {
      at = new Date(new Date(lastSentAt).getTime() + MIN_GAP_HOURS * 3600e3);
      continue;
    }
    at = eveningAfter(at, 1, tz);
    evening = true;
  }
  return at;
}

/**
 * The one decision the sender asks every run, per account:
 *   { action: 'send', step, path } | { action: 'miss', step } | { action: 'wait', step?, at? } | { action: 'done' }
 * @param {object} o
 * @param {Date} o.now
 * @param {string|Date} o.createdAt
 * @param {string} o.path        path decided at the first hour (or now, for A-D)
 * @param {string} [o.tz]
 * @param {Record<string,{at:Date|string,status:'sent'|'missed'|'skipped'}>} [o.history] by step
 * @param {Set<string>} [o.openingDays] YYYY-MM-DD (New York) with a Broadway opening night
 */
function nextAction({ now, createdAt, path, tz, history = {}, openingDays }) {
  tz = validTz(tz);
  const nowMs = new Date(now).getTime();
  if (nowMs - new Date(createdAt).getTime() < CLASSIFY_AFTER_MINUTES * 60e3) return { action: 'wait' };
  const sentTimes = Object.values(history).filter(h => h && h.status === 'sent').map(h => new Date(h.at).getTime());
  const lastSentAt = sentTimes.length ? new Date(Math.max(...sentTimes)) : null;
  for (const step of STEPS) {
    if (history[step]) continue;
    const evening = !(step === 'welcome' && (path === 'E' || path === 'F'));
    const due = deferDue(baseDueAt(step, path, createdAt, tz), { tz, openingDays, lastSentAt, evening });
    if (nowMs < due.getTime()) return { action: 'wait', step, at: due };
    if (nowMs - due.getTime() > SEND_WINDOW_HOURS * 3600e3) return { action: 'miss', step };
    return { action: 'send', step, path };
  }
  return { action: 'done' };
}

/**
 * Which day-10 email, if any.
 *  - 'scorecard': 3+ shows in Seen (the Scorecard is open) and they added a
 *    Seen show since the welcome went out.
 *  - 'news': path E only (C's saves get the Thursday show updates email),
 *    when a show they looked at has real news.
 *  - null: nothing worth sending.
 */
function day10Kind({ path, seenCount, addedSinceWelcome, newsCount }) {
  if (seenCount >= 3 && addedSinceWelcome > 0) return 'scorecard';
  if (path === 'E' && newsCount > 0) return 'news';
  return null;
}

/** Day-2 note version: people who used the site vs people still looking. */
function noteKind(path) {
  return RATER_PATHS.has(path) ? 'question' : 'found';
}

/** Sending is on for this account (switch on, created after it, not in the control group). */
function seriesEligible({ userId, createdAt }, sendFrom = SERIES_SEND_FROM) {
  if (!sendFrom) return { eligible: false, reason: 'off' };
  if (new Date(createdAt).getTime() < new Date(sendFrom).getTime()) return { eligible: false, reason: 'before-switch' };
  if (inHoldoutWindow(createdAt, sendFrom) && isHoldout(userId)) return { eligible: false, reason: 'holdout' };
  return { eligible: true };
}

/** Resend idempotency key per account and step. */
/**
 * Has the reader stopped the getting-started emails? Read from Resend, which
 * holds every email choice (BRO-9315): a contact unsubscribed from everything,
 * or opted out of the getting_started topic (the footer's settings page or a
 * mail app's one-click unsubscribe), gets no more steps.
 * @param {{contact: {unsubscribed?: boolean}|null, topics: Array<{id: string, subscription: string}>, topicId: string}} o
 * @returns {null|'unsubscribed'|'topic-off'} null = keep sending
 */
function stopReason({ contact, topics = [], topicId }) {
  if (!contact) return null;
  if (contact.unsubscribed) return 'unsubscribed';
  if (topics.some(t => t && t.id === topicId && t.subscription === 'opt_out')) return 'topic-off';
  return null;
}

function idempotencyKeyFor(userId, step) {
  return `welcome-series/${userId}/${step}`;
}

module.exports = {
  SERIES_SEND_FROM, HOLDOUT_PERCENT, HOLDOUT_WEEKS, SEND_HOUR_LOCAL, DEFAULT_TZ,
  QUIET_WEEKDAYS, SEND_WINDOW_HOURS, MIN_GAP_HOURS, CLASSIFY_AFTER_MINUTES, STEPS,
  classifyPath, isHoldout, inHoldoutWindow, validTz, localParts, localDate, zonedTime,
  eveningAfter, baseDueAt, deferDue, nextAction, day10Kind, noteKind, seriesEligible,
  idempotencyKeyFor, stopReason,
};
