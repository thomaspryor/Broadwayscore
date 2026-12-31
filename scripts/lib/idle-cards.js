'use strict';
/**
 * idle-cards.js (BRO-10028): how many open cards nobody has worked for a week, with nothing scheduled.
 *
 * WHY: the owner has been told many times that stuck cards were fixed. This is the outside measure
 * of whether they are, so the fix must not be able to grade itself: nothing here reads
 * card-next-step.js or a board category other than "a question is in front of the owner". It looks
 * at raw facts: when a worker last claimed, ran on or reported on the card, and whether a date is
 * written on it.
 *
 * Two ways to make `idle` look good without doing the work, and the count that shows each:
 *   - claim a card and pause it again: a card open AGED_DAYS with no date and no question counts
 *     however often someone touched it (`aged` says how many are counted only for that);
 *   - put a date on it: `dated` counts the cards a date takes out of `idle`, and `far` those whose
 *     date is more than MAX_DATE_AHEAD_DAYS off (four real ones on 2026-12-26, all Tony season 2027).
 * Recorded nightly on the board-targets ledger row (scripts/board-targets-check.js --record), shown
 * with its trend in the morning email (board-summary.js renderIdleHtml).
 */

const DAY_MS = 86_400_000;
const IDLE_DAYS = 7;
const AGED_DAYS = 21;
const MAX_DATE_AHEAD_DAYS = 60;
// The recheck job needs a night or two to act on a date that has just passed.
const DATE_SLACK_DAYS = 2;
// Owner target: at or near zero for three weeks. A day above this is shown as a bad day.
const GOOD_DAY_MAX = 5;
// Cards that hold a job's data or a running log and are never work. By hand, each with its reason:
// a pattern here would let a card excuse itself.
const STANDING_CARDS = Object.freeze({
  'BRO-4745': 'the Codex runner posts its run summaries here',
  'BRO-4799': 'holds the encrypted Codex login',
  'BRO-9243': 'app release log that every app release reads',
});
// The Codex runner opens a new log card by itself when the old one is full (codex-runner-card.js), so no list
// can name the next one. The one exception to the rule above: the exact title the runner gives its cards.
const RUNNER_LOG_TITLE_RE = /^Codex runner log \d{4}-\d{2}(?:-\d{2})? \(summaries only, no work\)$/;

/** PURE. A card that holds a job's data or log and is never work. */
function isStandingCard(issue) {
  return Object.hasOwn(STANDING_CARDS, String(issue && issue.identifier)) || RUNNER_LOG_TITLE_RE.test(String((issue && issue.title) || ''));
}

const commentsOf = (issue) => ((issue && issue.comments && issue.comments.nodes) || []).filter((c) => c && Number.isFinite(Date.parse(c.createdAt)));

/** PURE. Is this comment a worker starting, running or reporting? */
function isWorkComment(body) {
  const { parseSessionReportStatus } = require('./linear-session-reporting.js');
  const text = String(body || '').trimStart();
  return /^(?:Claimed by |<!-- codex-runner|## Codex runner\b)/.test(text) || parseSessionReportStatus(text) != null;
}

/** PURE. When someone last worked the card (its filing counts as the first touch). */
function lastWorkedMs(issue) {
  const times = commentsOf(issue).filter((c) => isWorkComment(c.body)).map((c) => Date.parse(c.createdAt));
  return Math.max(...[Date.parse(issue.createdAt), ...times].filter(Number.isFinite));
}

/** PURE. The card's newest written date that is still ahead (or just passed), or null. */
function dateAheadMs(issue, nowMs) {
  const { parseRecheckAfter } = require('./recheck-stamp.js');
  const { parseNotBeforeMs } = require('./card-not-before.js');
  const newestFirst = commentsOf(issue).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).map((c) => c.body);
  const recheck = [...newestFirst, issue.description].map((t) => parseRecheckAfter(t)).find((d) => d != null);
  const ahead = [parseNotBeforeMs(issue.description), recheck].filter((d) => d != null && d > nowMs - DATE_SLACK_DAYS * DAY_MS);
  return ahead.length ? Math.min(...ahead) : null;
}

/**
 * PURE. The nightly counts. Ids and counts only: the ledger is public.
 * @param {Array<object>} issues open issues with comments.nodes
 * @param {{nowMs:number, waitingOwnerIds?:Set<string>}} opts waitingOwnerIds: cards whose question is in front of the owner
 */
function idleCounts(issues, { nowMs, waitingOwnerIds = new Set() }) {
  const idle = [];
  let aged = 0;
  let dated = 0;
  let far = 0;
  for (const issue of issues || []) {
    if (!issue || isStandingCard(issue) || waitingOwnerIds.has(issue.identifier)) continue;
    const idleDays = (nowMs - lastWorkedMs(issue)) / DAY_MS;
    const date = dateAheadMs(issue, nowMs);
    const old = (nowMs - Date.parse(issue.createdAt)) / DAY_MS >= AGED_DAYS;
    if (date != null) {
      if (idleDays >= IDLE_DAYS || old) { dated++; if (date > nowMs + MAX_DATE_AHEAD_DAYS * DAY_MS) far++; }
      continue;
    }
    const agedOnly = idleDays < IDLE_DAYS && old;
    if (agedOnly) aged++;
    if (idleDays >= IDLE_DAYS || agedOnly) idle.push({ id: issue.identifier, days: Math.floor(idleDays) });
  }
  idle.sort((a, b) => b.days - a.days || a.id.localeCompare(b.id));
  return { count: idle.length, oldestDays: idle.length ? idle[0].days : 0, aged, dated, far, ids: idle.map((c) => c.id) };
}

/**
 * PURE. Board-targets ledger rows -> one entry per nightly date, oldest first, last `days`. A night whose
 * board read failed is { date, count: null }, never 0 and never silently skipped.
 */
function idleTrend(rows, days = 21) {
  const byDay = new Map();
  // The ledger merges by union, so file order is not time order.
  const nightly = (rows || []).filter((r) => r && r.kind === 'nightly' && r.date && 'idle' in r);
  for (const r of nightly.sort((a, b) => String(a.ts || '').localeCompare(String(b.ts || '')))) {
    if (r.idle && Number.isFinite(r.idle.count)) byDay.set(r.date, { date: r.date, ...r.idle });
    else if (!byDay.has(r.date)) byDay.set(r.date, { date: r.date, count: null });
  }
  return [...byDay.values()].sort((a, b) => a.date.localeCompare(b.date)).slice(-days);
}

module.exports = { IDLE_DAYS, AGED_DAYS, MAX_DATE_AHEAD_DAYS, GOOD_DAY_MAX, STANDING_CARDS, isStandingCard, isWorkComment, lastWorkedMs, dateAheadMs, idleCounts, idleTrend };
