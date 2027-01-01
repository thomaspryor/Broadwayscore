'use strict';
/**
 * card-next-step.js (BRO-10028): what moves this open card next, or null when nothing ever will.
 *
 * WHY: board-handlers.js proves every board ROW has a job that applies to it. Many of those jobs
 * skip or only nominate individual CARDS, so a card could sit in a covered row with nothing that
 * would ever take it. Measured live 2026-12-26: 35 of 300 open cards, after every earlier cleanup
 * had closed one route and left the rest. This asks the question per card, using the pickers' own
 * rules (cloud-worker-pick skipReason/historySkipReason, the Mac drain's macOnlyRefusalReason)
 * evaluated HORIZON_MS ahead, so a cooldown that ends by itself is a next step and a skip that
 * never ends is not.
 *
 * It reports only: it lifts no hold and writes nothing. The 4-hourly "Work stalled site fix
 * tickets" Claude check works the list (docs/cloud-routines/stalled-cards.md), the morning email
 * counts it (board-summary.js cardPlaces). Whether that works is judged by a separate count that
 * never reads this file: scripts/lib/idle-cards.js. Pure functions only.
 */

const DAY_MS = 86_400_000;
// Longer than every cooldown that ends by itself (72 h pause, 72 h quiet alert, 48 h recheck grace, 6 h idle).
const HORIZON_MS = 8 * DAY_MS;
// A pickable card nobody picked: Low priority waits longest, about a week in practice.
const PICK_WAIT_MAX_MS = 10 * DAY_MS;
const MAC_WAIT_MAX_MS = 14 * DAY_MS;
const STARTED_QUIET_MS = 7 * DAY_MS;
// Drafting jobs (enrich-card-acceptance, llm-triage, owner-hold-sweep) run daily; give them two turns first.
const SETTLE_MS = 2 * DAY_MS;

const TIER_OF = { 1: 'p0p1', 2: 'p0p1', 3: 'p2', 4: 'p3' };
// Dated reports a job posts on its card: "Auto-filed by ..." refreshes and "<Name> audit YYYY-MM-DD (BRO-N): ...".
// The second kept BRO-9099 looking worked for 17 days: a new audit note every morning, no session since Dec 9.
const JOB_REPORT_RE = /^\s*(?:Auto-filed by |[A-Z][\w /-]{2,60} audit \d{4}-\d{2}-\d{2} \(BRO-\d+\):)/;
const nodesOf = (issue) => ((issue && issue.comments && issue.comments.nodes) || []).filter((c) => c && Number.isFinite(Date.parse(c.createdAt)));

// A comment that changes what can take the card, as opposed to one that only says something.
const ROUTE_CHANGE_RE = /^[ \t>*_-]*(?:VERIFY(?: \(correction\))?|RECHECK-AFTER|BLOCKER-CLEARED)[ \t*_]*:/m;

/**
 * PURE. Time since a person or session last wrote on the card, else since filing. Not updatedAt: bot edits
 * move it. Machine notes (daily "Auto-filed" refreshes, sweep markers) do not count, or a card one is
 * posted on every day would never come up. routeOnly also drops comments that only say something, and on a
 * card nobody holds now, past claims and session reports: claiming and pausing moves nothing.
 */
function quietMs(issue, nowMs, { routeOnly = false } = {}) {
  const { isMachineComment } = require('./cloud-worker-pick.js');
  const { parseSessionReportStatus } = require('./linear-session-reporting.js');
  const held = !routeOnly || (issue.state && issue.state.type === 'started');
  const starts = (body) => held && /^\s*Claimed by /.test(body);
  const counts = (body) => starts(body) || (!isMachineComment(body) && !JOB_REPORT_RE.test(body)
    && (!routeOnly || ROUTE_CHANGE_RE.test(body) || (held && parseSessionReportStatus(body.trimStart()) != null)));
  const times = nodesOf(issue).filter((c) => counts(String(c.body || ''))).map((c) => Date.parse(c.createdAt)).concat(Date.parse(issue.createdAt)).filter(Number.isFinite);
  return times.length ? nowMs - Math.max(...times) : 0;
}

/** PURE. The worker picker's verdict at time t: null when a Claude worker would take the card. */
function pickerSkip(issue, t) {
  const pick = require('./cloud-worker-pick.js');
  const tier = TIER_OF[Number(issue.priority)];
  if (!tier) return 'no-priority';
  return pick.skipReason(issue, t, { tier }) || pick.historySkipReason(issue, nodesOf(issue), t, { cloudLane: true });
}

/**
 * PURE. When the card's own date last let someone take it (ms), or null: its newest RECHECK-AFTER, plus the
 * two days the nightly recheck gets first on a paused card, or its NOT-BEFORE. A wait starts then, however long
 * ago the card was last written on: BRO-7471 and BRO-7472 were called stuck half an hour after their release.
 */
function releasedMs(issue, nowMs) {
  const pick = require('./cloud-worker-pick.js');
  const newestFirst = nodesOf(issue).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).map((c) => c.body);
  const stamp = [...newestFirst, issue.description].map((t) => require('./recheck-stamp.js').parseRecheckAfter(t)).find((d) => d != null);
  const releases = [
    stamp == null ? null : stamp + (pick.isPausedBacklog(issue) ? pick.RECHECK_DUE_GRACE_MS : 0),
    require('./card-not-before.js').parseNotBeforeMs(issue.description),
  ].filter((d) => d != null && d <= nowMs);
  return releases.length ? Math.max(...releases) : null;
}

/** PURE. A card a job keeps data on (the Codex login, run logs): its title or park line says never to close it. */
function isStorageCard(issue) {
  const hd = require('./headless-dispatchability.js');
  return [issue.title || '', ...hd.parkReasons(issue.description || '')].some((t) => /\bdo not close\b|\bclosing or archiving it forces\b/i.test(t));
}

/**
 * PURE. -> { by, why }: `by` is session | owner | date | storage | probe | alert | root-cause | mac | worker, or null (stranded).
 * @param {object} issue open Linear issue with comments.nodes
 * @param {{category: string, nowMs: number, recurrence?: object|null, grace?: boolean}} ctx category from
 *   categorizeBoard. grace: false judges the card as it stands, without the time a fresh comment buys: only a
 *   new check or date, or a claim or report on a card still in progress, restarts a wait (scripts/stuck-cards.js --check).
 */
function nextStep(issue, { category, nowMs, recurrence = null, grace = true }) {
  const stateType = issue.state && issue.state.type;
  const quiet = quietMs(issue, nowMs, { routeOnly: !grace });
  const none = (why) => ({ by: null, why });
  if (category === 'waiting-owner') return { by: 'owner', why: 'has a question the owner sees' };
  if (category === 'dated-future' || category === 'scheduled') return { by: 'date', why: 'waits for its date' };
  if (isStorageCard(issue)) return { by: 'storage', why: 'holds data for a job and is not work' };
  if (/^\s*NO-RECLAIM\s*:/im.test(issue.description || '') && quiet < MAC_WAIT_MAX_MS) return { by: 'session', why: 'a project thread holds it' };
  if (stateType === 'started') return quiet < STARTED_QUIET_MS ? { by: 'session', why: 'a session is on it, or the reclaim sweep takes it back' } : none('started, then quiet');
  if (recurrence && require('./recurrence-classes.js').rootCauseRouteReason(issue, recurrence, nowMs)) return { by: 'root-cause', why: 'waits for its root-cause card' };
  const waited = Math.min(quiet, nowMs - (releasedMs(issue, nowMs) ?? -Infinity));
  const settling = grace && (nowMs - Date.parse(issue.createdAt) < SETTLE_MS || quiet < SETTLE_MS);

  if (require('./mac-only-marker.js').isMacOnlyCard(issue)) {
    const { macOnlyRefusalReason } = require('./linear-drain-parked.js');
    const refusal = macOnlyRefusalReason({ ...issue, state: { ...issue.state, type: 'unstarted' } }, nowMs + HORIZON_MS)
      || (stateType !== 'unstarted' ? 'the Mac job reads Todo only' : waited >= MAC_WAIT_MAX_MS ? 'the Mac job has not taken it' : null);
    if (!refusal) return { by: 'mac', why: 'in line for the Mac' };
    return settling ? { by: 'mac', why: `settling: ${refusal}` } : none(`mac: ${refusal}`);
  }

  const skip = pickerSkip(issue, nowMs + HORIZON_MS);
  if (skip === 'dispatch-probe') return { by: 'probe', why: 'pipeline test card' };
  if (skip === 'aggregate-metric') return { by: 'alert', why: 'only counts other cards; clears when they close' };
  // Ends when the stamp's date comes; idle-cards.js counts far-off ones apart.
  if (skip === 'recheck-pending') return { by: 'date', why: 'waits for its RECHECK-AFTER date' };
  if (skip === 'not-before') return { by: 'date', why: 'waits for its NOT-BEFORE time' };
  if (!skip) {
    // Still in a cooldown today: its wait only starts when that ends.
    return waited < PICK_WAIT_MAX_MS || (grace && pickerSkip(issue, nowMs)) ? { by: 'worker', why: 'a worker takes it' } : none('ready, but no worker has picked it');
  }
  return settling ? { by: 'worker', why: `settling: ${skip}` } : none(skip);
}

/**
 * PURE. Every open card with no next step, quietest first (so one a session just tried goes to the back).
 * @param {Array<object>} issues raw open board (board-categories.js fetchOpenBoard)
 * @param {{cards: Array<{identifier, category}>}} report categorizeBoard() of the same issues
 */
function strandedCards(issues, report, { nowMs, recurrence = null, grace = true }) {
  const categoryOf = new Map(((report && report.cards) || []).map((c) => [c.identifier, c.category]));
  const out = [];
  for (const issue of issues || []) {
    if (!issue || !categoryOf.has(issue.identifier)) continue;
    const category = categoryOf.get(issue.identifier);
    let step;
    // A card the rules crash on is one nothing will move either.
    try { step = nextStep(issue, { category, nowMs, recurrence, grace }); } catch (err) { step = { by: null, why: `unreadable: ${String(err.message).slice(0, 80)}` }; }
    if (step.by === null) out.push({ identifier: issue.identifier, title: issue.title, priority: issue.priority, category, why: step.why, quietDays: Math.floor(quietMs(issue, nowMs, { routeOnly: !grace }) / DAY_MS) });
  }
  return out.sort((a, b) => b.quietDays - a.quietDays || a.identifier.localeCompare(b.identifier));
}

/** I/O. The recurrence snapshot the worker picker reads, or null. */
function readRecurrence(file = require('path').join(__dirname, '../../data/audit/recurrence-classes.json')) {
  try { return JSON.parse(require('fs').readFileSync(file, 'utf8')); } catch { return null; }
}

module.exports = { HORIZON_MS, PICK_WAIT_MAX_MS, MAC_WAIT_MAX_MS, STARTED_QUIET_MS, SETTLE_MS, quietMs, nextStep, strandedCards, readRecurrence };
