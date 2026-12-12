'use strict';

/**
 * missed-broadcasts.js — finds shows whose opening-night email never reached
 * subscribers, AFTER the broadcast pipeline has stopped looking at them.
 *
 * WHY THIS EXISTS (electra-persona-west-end-2026, opened 2026-09-01):
 * .github/workflows/opening-night-broadcast.yml only considers shows inside a
 * 2-day lookback window (its `find` step, `LOOKBACK=${{ inputs.lookback_days
 * || 2 }}`). That show qualified on review count but its checklist gate found
 * QA errors on every run, so the send was blocked; ~2 days later it left the
 * window and the pipeline stopped considering it. No broadcast, and — because
 * the overdue pager is itself gated on `pending_shows != ''` — no alert
 * either. The owner found out a week later, by noticing that a DIFFERENT
 * show's email had arrived and this one's never had.
 *
 * WHY THE PREDICATE IS DURABLE, NOT EDGE-TRIGGERED:
 * the obvious fix — "page on the show's final day in the window" — was
 * reviewed and rejected. It only fires if a run lands on that specific day AND
 * clears the time gate (runs before 11:00 UTC are skipped) AND the readiness
 * gate AND the overdue step's own 24h per-show dedup, which filters the show
 * out before any escalation branch runs (opening-night-broadcast.yml:851).
 * Four separate ways to silently miss the one moment that mattered. This
 * predicate is true every day until the condition is resolved, so it cannot be
 * missed by not being asked on the right day.
 *
 * WHY IT CLASSIFIES INSTEAD OF RETURNING A BOOLEAN:
 * "no email reached subscribers" has three causes with three different — and
 * NOT interchangeable — remediations. Telling the owner to re-run the
 * broadcast on a show whose draft may already have gone out would double-send
 * to real subscribers (CLAUDE.md §17). See classifyBroadcastState.
 *
 * No clock of its own. The legacy two-argument roundup predicate reads the
 * show's opening date locally; callers with show data pass it explicitly.
 * scripts/check-missed-broadcasts.js does
 * the file reads and the alert routing (CLAUDE.md §15).
 */

const { migrateSentRecord } = require('./broadcast-state');
const { evaluateBroadcastReadiness } = require('./broadcast-readiness');
const { priorRunClassifier } = require('./prior-run-sibling');

// Only these two ever broadcast — mirrors the category allowlist in
// opening-night-broadcast.yml's `find` step and findRecentlyOpenedShows.
// Off-Broadway / off-West-End subscribers did not opt into those markets.
const BROADCAST_CATEGORIES = new Set(['broadway', 'west-end']);

// Owner decision 2026-12-02 (BRO-8703): a "never reached subscribers" page is only
// useful while the owner can still act on it. Blue Man Group opened 2026-11-17
// and was paged on 2026-12-02, after the Sunday round-up had gone out and the
// owner had chosen not to send it. So a show pages at most twice, the morning
// after opening (about 8 hours) and one day later (about 24 hours), and never
// after that. Ages are UTC calendar days since opening (daysSinceOpening); the
// sweep runs once a day (cron 02:15 UTC, which GitHub starts anywhere from 02:15 to
// about 09:00), so these are the first and second sweeps after curtain: roughly 2 to 9
// hours and 26 to 33 hours after a 7pm ET opening. '8h' and '24h' are nominal stage
// names, never shown to the owner as exact times. The first sweep usually runs BEFORE
// the pipeline's 12:30 UTC draft run, so its page is a heads-up the draft may follow.
const ALERT_STAGE_BY_AGE = { 1: '8h', 2: '24h' };
const ALERT_STAGES = ['8h', '24h'];
const ALERT_MIN_AGE_DAYS = 1;

// Shows younger than this stay out of the daily health digest: a show that opened
// yesterday and is still mid-pipeline is not a finding, it is an alert in flight.
// Older ones stay in the snapshot (and the digest) for DEFAULT_MAX_REPORT_AGE_DAYS
// without paging, so a missed send can still never vanish silently.
const DEFAULT_MIN_AGE_DAYS = 3;

// The opening-night broadcast pipeline did not exist before this date — the
// earliest record in opening-night-sent.json is 2026-03-19 (62 records checked
// on 2026-09-07). Shows that opened before it never had an opening-night email
// and never will; reporting them as "missed" would bury three real findings
// under 48 entries reaching back to The Phantom of the Opera (1986). This is a
// floor on what the pipeline was ever RESPONSIBLE for, which is why it is a
// fixed date rather than a rolling window.
const BROADCAST_PIPELINE_EPOCH = '2026-03-19';

// Retention for the report. Past the 24h alert stage a show stops paging but
// stays in the snapshot so it cannot vanish silently the way the original bug
// did; past this it leaves the report too, because a months-old never-sent show
// is neither actionable nor news.
const DEFAULT_MAX_REPORT_AGE_DAYS = 90;

const MS_PER_DAY = 86_400_000;

/**
 * Whole days between a bare 'YYYY-MM-DD' opening date and `now`, both anchored
 * to UTC midnight. Parsing the parts explicitly (rather than `new Date(str)`
 * plus `setHours`, as the workflow's inline blocks do) keeps this stable
 * regardless of the runner's TZ — that mixed UTC-parse/local-truncate pairing
 * shifts by a day for anyone west of Greenwich.
 */
function daysSinceOpening(openingDate, now) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(openingDate || ''));
  if (!m) return null;
  const opened = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const today = new Date(now);
  const todayUtc = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  return Math.round((todayUtc - opened) / MS_PER_DAY);
}

/**
 * Why did this show's audience never get mail? Returns one of:
 *
 *   'sent'          — resolved, not reported.
 *   'never-drafted' — the pipeline never produced a Resend draft. THE bug this
 *                     sweep exists for. Safe to re-run the broadcast.
 *   'draft-stuck'   — a draft exists in Resend and was never sent. `completed`
 *                     is set at draft CREATION (recordDraftCompletion in
 *                     send-opening-night-broadcast.js), not at send, so these
 *                     look successful to any check that trusts `completed`
 *                     alone — three West End shows sat in this state for two
 *                     months. Remediation is to press Send in Resend, NOT to
 *                     re-run the pipeline (which would create a second draft).
 *   'discarded'     — the owner chose not to send; the unsent draft was
 *                     deleted on purpose (BRO-2935). Resolved, not reported.
 *   'draft-unknown' — a draft existed and Resend now 404s it, with no observed
 *                     'sent' poll. Genuinely ambiguous: broadcast-state.js
 *                     documents that Resend reaps SENT broadcasts within hours,
 *                     so this is very often a delivered send whose record was
 *                     merely reaped before the reconciler saw it. MUST NOT be
 *                     told to re-send — that is how you email subscribers
 *                     twice (CLAUDE.md §17).
 *
 * Note the deliberate asymmetry: 'deleted' WITH completed:true is treated as
 * sent, because applyResendStatusUpdate only preserves completed on a 404 when
 * the record was previously observed sent. That is the same reasoning the
 * reconciler uses; it is mirrored here, not re-derived.
 */
function classifyBroadcastState(record) {
  if (!record) return 'never-drafted';
  // Deleted unsent on purpose (BRO-2935). Before the 'deleted' branch below,
  // which would read it as an ambiguous draft-unknown.
  if (record.discardedAt) return 'discarded';
  const m = migrateSentRecord(record);

  if (m.draftStatus === 'sent') return 'sent';
  // Legacy/manual entry with no draft id: migrateSentRecord maps completed:true
  // to 'sent' above, so anything left here without an id was never drafted.
  if (!m.draftId) return m.completed === true ? 'sent' : 'never-drafted';

  if (m.draftStatus === 'deleted') return m.completed === true ? 'sent' : 'draft-unknown';
  // 'cancelled' is a user-initiated terminal failure (broadcast-state.js
  // TERMINAL_FAILURE_STATUSES) and shouldRequeueShow deliberately re-queues it,
  // so it is safe to re-send — same class as never-drafted.
  if (m.draftStatus === 'cancelled') return 'never-drafted';

  return 'draft-stuck'; // draft | queued | sending
}

/**
 * State for one show, looking past its own record. Every draft is written
 * under several tracker keys that share one draftId (the `market:id[+id]`
 * broadcastKey record plus a mirror per show, see recordDraftCompletion in
 * send-opening-night-broadcast.js), and the reconciler updates them one key at
 * a time. If one GET fails the copies disagree, and reading only the per-show
 * mirror paged the owner for a School Girls email they had already sent from
 * the Resend UI (BRO-4474: the broadway: record said sent, the mirror said
 * draft). A send observed on ANY record of the same draft is a send.
 *
 * Only records with the SAME draftId count, so a stale sibling broadcast (an
 * older combo that was later recreated) can never vouch for a new draft.
 */
function classifyShowBroadcastState(sentShows, showId) {
  const state = classifyBroadcastState((sentShows || {})[showId]);
  if (state === 'sent') return state;
  return sentOnSiblingRecord(sentShows, showId) ? 'sent' : state;
}

/**
 * True when a record OTHER than the show's own per-show mirror observed the
 * send: one sharing the mirror's draftId, or (no mirror at all) a sent
 * `market:a+b` key naming the show. Never consults the mirror's own state,
 * so re-queue gates (send-opening-night-broadcast.js, broadcast-deadline.js)
 * can add it on top of shouldRequeueShow without inheriting this file's
 * different reading of the mirror itself.
 */
/**
 * Tracker key grammar, shared with lib/broadcast-dismiss.js and
 * lib/broadcast-status.js. Side keys (previews, overdue alerts) are not
 * broadcast records. A record key is '<id>' or '<market>:<id>[+<id>...]'.
 */
const SIDE_KEY_RE = /^(preview|overdue-alert):/;
function isSideKey(key) { return SIDE_KEY_RE.test(key); }
/** Show ids a record key covers: 'a' -> [a], 'broadway:a+b' -> [a, b]. */
function keyShowIds(key) {
  const m = /^[a-z-]+:([^:]+)$/.exec(key);
  return m ? m[1].split('+') : [key];
}

function sentOnSiblingRecord(sentShows, showId) {
  const shows = sentShows || {};
  const own = shows[showId];
  for (const [key, rec] of Object.entries(shows)) {
    if (key === showId || !rec) continue;
    if (isSideKey(key)) continue;
    if (own) {
      if (!own.draftId || rec.draftId !== own.draftId) continue;
    } else {
      // No per-show mirror (recordDraftCompletion always writes one today,
      // but a partial merge could drop it).
      if (!key.includes(':') || !keyShowIds(key).includes(showId)) continue;
    }
    if (classifyBroadcastState(rec) === 'sent') return true;
  }
  return false;
}

/**
 * The record that proves the send for display (sentAt, reviewCount), or null.
 * Status pages used to trust `completed`, which is set at DRAFT creation, so a
 * draft waiting in Resend read "Broadcast sent at Invalid Date" (sentAt null).
 */
function findSentRecord(sentShows, showId, market) {
  const shows = sentShows || {};
  const candidates = [shows[showId], market ? shows[`${market}:${showId}`] : null];
  for (const rec of candidates) if (rec && classifyBroadcastState(rec) === 'sent') return rec;
  const own = shows[showId];
  for (const [key, rec] of Object.entries(shows)) {
    if (key === showId || !rec || key.startsWith('preview:') || key.startsWith('overdue-alert:')) continue;
    const m = /^[a-z-]+:([^:]+)$/.exec(key);
    const related = own && own.draftId ? rec.draftId === own.draftId : !!(m && m[1].split('+').includes(showId));
    if (related && classifyBroadcastState(rec) === 'sent') return rec;
  }
  return null;
}

/**
 * Cross-check alertable 'draft-stuck' shows against Resend before paging
 * (BRO-4474). The tracker is only as fresh as the reconciler's last good poll,
 * so a send the reconciler missed paged the owner for an email they had sent.
 *
 *   live 'sent'    -> dropped from the result (not a missed broadcast)
 *   live 'deleted' -> relabelled 'draft-unknown'. Resend reaps SENT broadcasts
 *                     (~24h), so a 404 on a draft we last saw unsent is the
 *                     ambiguous case, and must get the "verify in Resend first,
 *                     do not re-send" text, never "open the draft and send it"
 *                     at a URL that no longer exists.
 *   anything else, an error, or out of time -> unchanged (pages as before).
 *
 * `fetchStatus(draftId)` resolves to a Resend status string or null on error.
 * `deadlineMs` bounds the WHOLE pass: the sweep runs under a 2-minute step
 * timeout and writes its snapshot and pages only afterwards, so a slow Resend
 * must never cost the day's pages. Returns { missed, confirmedSent, notes }.
 */
async function applyLiveBroadcastStatus(missed, sentShows, fetchStatus, { deadlineMs = 30_000, now = Date.now } = {}) {
  const shows = sentShows || {};
  const stop = now() + deadlineMs;
  const drop = new Set();
  const relabel = new Set();
  const confirmedSent = [];
  const notes = [];
  for (const m of missed) {
    if (!m.alertable || m.state !== 'draft-stuck') continue;
    const draftId = (shows[m.id] || {}).draftId;
    if (!draftId) continue;
    const remaining = stop - now();
    if (remaining <= 0) { notes.push(`${m.id}: live check skipped (time budget spent)`); continue; }
    let timer;
    const status = await Promise.race([
      Promise.resolve().then(() => fetchStatus(draftId)).catch(() => null),
      new Promise((r) => { timer = setTimeout(() => r(null), remaining); }),
    ]);
    clearTimeout(timer);
    if (status === 'sent') { drop.add(m.id); confirmedSent.push(m.id); }
    else if (status === 'deleted') relabel.add(m.id);
    else if (status == null) notes.push(`${m.id}: live check failed or timed out; paging on tracker state`);
  }
  return {
    missed: missed
      .filter((m) => !drop.has(m.id))
      .map((m) => (relabel.has(m.id) ? { ...m, state: 'draft-unknown' } : m)),
    confirmedSent,
    notes,
  };
}

/** Kept for callers that only need the boolean. */
function hasCompletedBroadcast(sentShows, showId) {
  return classifyShowBroadcastState(sentShows, showId) === 'sent';
}

/**
 * True if a West End show was already featured in a Weekly Round-up email
 * ACTUALLY DELIVERED to West End subscribers (data/newsletter-state.json
 * `.issues[].featuredShowIds`) — the same Critics' Take/score/review-count
 * content a redundant force-send would repeat (owner decision 2026-09-08,
 * BRO-3088: West End does not get an individual broadcast as a matter of
 * course when the Round-up already covered it). Broadway has no equivalent
 * weekly digest, so this predicate is only meaningful for West End — callers
 * must gate on category themselves.
 *
 * MUST exclude `edition: 'broadway'` issues. Resend audience is derived
 * strictly from edition in create-broadcast-draft.mjs: `EDITION === 'west-end'
 * ? 'west-end' : 'general'` — two DISTINCT audience lists ("General is the
 * weekly newsletter list. west-end is the smaller WE list."). generate.mjs
 * does render a West End openings section into the Broadway edition during a
 * quiet Broadway week (`quietBroadwayWeek` fallback), which is exactly why
 * the real 2026-08-31 issue that motivated this fix is tagged
 * edition:'broadway' with only West End show ids in featuredShowIds — but
 * that draft went to the 'general' audience, not 'west-end', so it is not
 * proof West End subscribers received it. Treating it as coverage would risk
 * silently suppressing the one channel that actually reaches them, in a
 * future week where a show's ONLY appearance happens to be quiet-week
 * Broadway-edition filler. Every show actually validated against this
 * predicate (electra-persona, the-story, abigails-party, a-month-in-the-
 * country, how-the-other-half-loves-west-end-2026) independently has a
 * properly `edition: 'west-end'`-tagged issue too, so this restriction does
 * not change any confirmed-correct outcome — it only removes a false-positive
 * risk for the next week. Untagged issues (pre edition-split) count, since
 * before the split there was one combined audience.
 */
function wasCoveredByWeeklyRoundup(issues, showId, openingDate) {
  if (!showId) return false;
  // The workflow still calls the two-argument API. Resolve its date from the
  // same local show data, but never replace an explicitly missing/invalid date.
  if (openingDate === undefined) {
    try {
      openingDate = require('./shows-json-path.js').readShowsList().find(s => s.id === showId)?.openingDate;
    } catch { return false; }
  }
  const calendarMs = value => {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return NaN;
    const ms = Date.parse(`${value}T00:00:00Z`);
    return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value ? ms : NaN;
  };
  const openedAt = calendarMs(openingDate);
  if (!Number.isFinite(openedAt)) return false;
  // RULE21 BRO-8274: featuredShowIds includes Coming Up links, and the sent
  // reconciler preserves every linked show. A week ending before press night
  // cannot cover its reviews. The newsletter week ends on Sunday (+6 days).
  return (issues || []).some((issue) => issue && issue.edition !== 'broadway'
    && calendarMs(issue.weekStart) + 6 * MS_PER_DAY >= openedAt
    && Array.isArray(issue.featuredShowIds) && issue.featuredShowIds.includes(showId));
}

/**
 * BRO-5447: a returning production (a declared `priorRuns` transfer or return)
 * carries its earlier run's reviews, so it clears the review-count floor on the
 * day it reopens without THIS run having been reviewed at all. Jesus Christ
 * Superstar moved from the Palladium (opened 2026-07-07, its own opening-night
 * draft already handled) to Drury Lane on 2026-10-16 with 32 reviews, 2 of them
 * about the new run; the sweep reported it as a qualified opening nobody
 * emailed, every day, and no round-up could ever "cover" it because the
 * round-up's fresh-run gate (newsletter/fresh-run-reviews.mjs, BRO-3822) rightly
 * refuses to announce it as newly opened. Owing an opening-night email is a
 * claim about this run, so for a returning production the readiness gate is
 * re-run without the reviews placed in a prior run (prior-run-sibling.js
 * priorRunClassifier, the same split the email's "N new reviews" line uses).
 *
 * Fails open (true) when the show has no priorRuns or its prior run cannot be
 * resolved to a window: a classifier gap must never hide an ordinary opening.
 * Pure.
 */
function currentRunQualifies(show, shows, showReviews) {
  if (!show || !Array.isArray(show.priorRuns) || show.priorRuns.length === 0) return true;
  const runs = priorRunClassifier(show, shows || []);
  if (!runs.windows.length) return true;
  // Drop only rows positively placed in a prior run; an undated row stays in,
  // so a metadata gap errs toward reporting a miss, never toward hiding one.
  return evaluateBroadcastReadiness((showReviews || []).filter((r) => !runs.isPrior(r)), show.category).ready;
}


/** '8h' on the first UTC day after opening, '24h' on the second, otherwise null. */
function alertStageForAge(age) {
  return Object.prototype.hasOwnProperty.call(ALERT_STAGE_BY_AGE, age) ? ALERT_STAGE_BY_AGE[age] : null;
}

/** One ledger condition per show AND stage, so the 24h page is not eaten by the 8h cooldown. */
function neverSentConditionKey(showId, stage) {
  return `broadcast:never-sent:${showId}:${stage}`;
}

/**
 * The alertable shows that should actually page this run. The 8h page is skipped
 * when the workflow's overdue pager (stamp `overdue-alert:<id>`) already told the
 * owner about the same show, or when a draft is already waiting (draft-stuck:
 * remind-unsent-broadcast-draft.js is nagging about it), so one missing email is
 * one notice. The 24h page always goes.
 */
function stagesToPage(missed, sentShows) {
  const sent = sentShows || {};
  return (missed || []).filter((m) => m && m.alertable && m.alertStage
    && !(m.alertStage === '8h' && (sent[`overdue-alert:${m.id}`] || m.state === 'draft-stuck')));
}

/** Title and closing line for a stage's page. The body (state, remedy) stays with the caller. */
function stageAlertCopy(m) {
  if (m.alertStage === '24h') {
    return {
      title: `Opening-night email still not out: ${m.title}`,
      footer: 'This is the last alert for this show. If you have decided not to send it, no action is needed.',
    };
  }
  return {
    title: `Opening-night email not out yet: ${m.title}`,
    footer: 'This is the first of two checks, run the morning after opening. You get one more check about a day from now, and nothing after that.',
  };
}

/**
 * @param {object} args
 * @param {Array}  args.shows     - shows.json `.shows`
 * @param {object} args.sentShows - opening-night-sent.json `.shows`
 * @param {Array}  args.reviews   - reviews.json entries
 * @param {number} args.now       - epoch ms
 * @param {Array}  [args.newsletterIssues] - newsletter-state.json `.issues`
 * @returns {Array<object>} unresolved shows, oldest-opening first. Each carries
 *   `state` (see classifyBroadcastState, plus 'covered-by-roundup') and
 *   `alertable` (true only on the 8h and 24h sweeps). Empty array is the healthy case.
 */
function findMissedBroadcasts({
  shows,
  sentShows,
  reviews,
  now,
  newsletterIssues = [],
  minAgeDays = ALERT_MIN_AGE_DAYS,
  maxReportAgeDays = DEFAULT_MAX_REPORT_AGE_DAYS,
  pipelineEpoch = BROADCAST_PIPELINE_EPOCH,
} = {}) {
  const reviewsByShow = new Map();
  for (const r of reviews || []) {
    if (!r || !r.showId) continue;
    const list = reviewsByShow.get(r.showId);
    if (list) list.push(r);
    else reviewsByShow.set(r.showId, [r]);
  }

  const missed = [];
  for (const s of shows || []) {
    if (!s || !s.id || !s.openingDate) continue;
    if (s.status !== 'open') continue;
    if (!BROADCAST_CATEGORIES.has(s.category)) continue;
    // Opera never broadcasts (see findRecentlyOpenedShows) — don't report the
    // absence of a send that is deliberately never attempted.
    if (s.type === 'opera') continue;

    // Pre-pipeline shows are not missed sends — nothing was ever owed to them.
    if (s.openingDate < pipelineEpoch) continue;

    const age = daysSinceOpening(s.openingDate, now);
    if (age === null || age < minAgeDays || age > maxReportAgeDays) continue;

    const state = classifyShowBroadcastState(sentShows, s.id);
    if (state === 'sent' || state === 'discarded') continue;

    // The real gate: Broadway needs 10 AND a DTLI/BWW (or lane-aggregator, BRO-6623)
    // aggregator, West End needs 12 and no aggregator. Reporting a Broadway
    // show with 13 reviews as a missed send would be a confident lie — it
    // never qualified in the first place.
    const showReviews = reviewsByShow.get(s.id) || [];
    const verdict = evaluateBroadcastReadiness(showReviews, s.category);
    if (!verdict.ready) continue;
    // Stricter than the sender on purpose (BRO-5447): a transfer whose own run is under the floor owes no email.
    if (!currentRunQualifies(s, shows, showReviews)) continue;

    // Only the never-drafted case is what the redundant-force-send scenario
    // this exists for looks like — a draft-stuck/draft-unknown show already
    // has Resend-side state that needs a human look regardless of round-up
    // coverage (a stray draft, an ambiguous 404), so don't paper over those.
    const roundupCovered = state === 'never-drafted'
      && s.category === 'west-end'
      && wasCoveredByWeeklyRoundup(newsletterIssues, s.id, s.openingDate);

    const alertStage = roundupCovered ? null : alertStageForAge(age);

    missed.push({
      id: s.id,
      title: s.title || s.id,
      category: s.category,
      openingDate: s.openingDate,
      daysSinceOpening: age,
      scoredReviews: verdict.count,
      readiness: verdict.reason,
      state: roundupCovered ? 'covered-by-roundup' : state,
      // Suppressed regardless of age: the Round-up already sent subscribers
      // this content, so there is nothing left to page about.
      alertable: alertStage !== null,
      // '8h' | '24h' | null. Exposed so callers never re-derive the schedule.
      alertStage,
      draftUrl: ((sentShows || {})[s.id] || {}).draftUrl || null,
    });
  }

  return missed.sort((a, b) => b.daysSinceOpening - a.daysSinceOpening || a.id.localeCompare(b.id));
}

// BRO-2935 had an unsent draft page weekly from 3 to 30 days old. Owner decision
// 2026-12-02 (BRO-8703): late reminders are noise, so the weekly page is off. The
// draft still shows in the snapshot/digest (and remind-unsent-broadcast-draft.js
// still sends its early reminders); the remedy is discard-broadcast-draft.yml.
// Raise this above 0 to bring the weekly page back.
const STALE_DRAFT_MAX_ALERT_AGE_DAYS = 0;

/**
 * Which stale drafts (broadcast-state.js findStaleDrafts) should page. A draft
 * whose show already pages through the never-sent alert ('draft-stuck' within
 * that show's age bound) is left to it, so one stuck email is one page.
 * Pure.
 */
function selectPageableStaleDrafts(staleDrafts, {
  alertableMissedIds = [], roundupCoveredIds = [], maxAgeDays = STALE_DRAFT_MAX_ALERT_AGE_DAYS,
} = {}) {
  const covered = new Set(alertableMissedIds);
  // BRO-3088: the owner declined individual West End sends once the Weekly
  // Round-up covered the show, so a draft whose shows all went out in the
  // round-up is not something to press Send on.
  const roundup = new Set(roundupCoveredIds);
  return (staleDrafts || []).filter((d) => d.ageDays <= maxAgeDays
    && !d.showIds.some((id) => covered.has(id))
    && !d.showIds.every((id) => roundup.has(id)));
}

/**
 * Health-digest view of a missed-broadcast snapshot (BRO-5447). Shows covered by
 * a weekly round-up did reach subscribers, so they are reported separately and
 * do not make the daily health row warn. alertable/agedOut are recounted over the
 * uncovered shows only (a covered show is stored alertable:false, so the raw
 * agedOutCount includes it). A snapshot without a `missed` array (older format)
 * falls back to its raw counts.
 * @returns {{uncovered:number, covered:number, alertable:number, agedOut:number}}
 */
// A show still inside its alert window (age < DEFAULT_MIN_AGE_DAYS) is an alert in flight.
function isInFlight(m) {
  return !!m && typeof m.daysSinceOpening === 'number' && m.daysSinceOpening < DEFAULT_MIN_AGE_DAYS
    && m.state !== 'covered-by-roundup';
}

/** Shows opened in the last two days that are not emailed yet, so the digest never says "all reached subscribers" over them. */
function countInFlightMissed(snap) {
  return Array.isArray(snap && snap.missed) ? snap.missed.filter(isInFlight).length : 0;
}

function summarizeMissedForHealth(snap) {
  if (!snap) return { uncovered: 0, covered: 0, alertable: 0, agedOut: 0 };
  if (!Array.isArray(snap.missed)) {
    return { uncovered: snap.missedCount || 0, covered: 0, alertable: snap.alertableCount || 0, agedOut: snap.agedOutCount || 0 };
  }
  // A show still inside its first-two-days alert window (stages "8h" and "24h") is an alert in flight, not a digest finding.
  const fresh = isInFlight;
  const covered = snap.missed.filter((m) => m && m.state === 'covered-by-roundup').length;
  const open = snap.missed.filter((m) => !(m && m.state === 'covered-by-roundup') && !fresh(m));
  const alertable = open.filter((m) => m && m.alertable).length;
  // Owner policy (BRO-8703, restated 2026-12-04): a show past its two-day alert window is never sent on its own,
  // the Sunday round-up carries it. So aged-out shows never raise an open finding a worker or the owner is
  // asked about (BRO-8767 asked about three of them again); they get their own neutral line.
  // `covered` stays real round-up coverage only; aged-out shows are reported on their own line by the health row.
  return { uncovered: alertable, covered, alertable, agedOut: open.length - alertable };
}

/**
 * BRO-7890: why a show with a completed tracker record is skipped, in words that match the real state. The send
 * script printed "already broadcast (completed)" for a draft created and never sent (completed:true, draftStatus
 * 'draft'), so a dry run told the owner the email was out when it sat unsent in Resend. Derived from
 * classifyBroadcastState (draftStatus + draftId) and sentAt, never from `completed` alone.
 */
function skipReasonForRecord(record) {
  const state = classifyBroadcastState(record);
  const r = record || {};
  const link = r.draftUrl ? `: ${r.draftUrl}` : '';
  switch (state) {
    case 'sent': return `already sent${r.sentAt ? ` at ${r.sentAt}` : ''}`;
    case 'draft-stuck': return `draft created${r.draftCreatedAt ? ` ${r.draftCreatedAt}` : ''}, NOT sent yet (status ${r.draftStatus || 'draft'})${link}`;
    case 'draft-unknown': return `draft ${r.draftId || ''} is gone from Resend and was never seen sent; check before re-drafting`.replace('  ', ' ');
    case 'discarded': return `draft deliberately discarded unsent${r.discardedAt ? ` at ${r.discardedAt}` : ''}`;
    default: return 'no draft on record';
  }
}

/**
 * BRO-9217: the one "is an opening-night draft owed for this show" answer, for callers that grade a draft
 * (the press-night morning grade). The grade used to re-derive it (floor, readiness, Reddit, then roundup
 * coverage and transfer runs) and each gap filed another "Opening night miss" card. Reads
 * findMissedBroadcasts with no age window, so it can never disagree with the tracker that pages the owner.
 * @returns {(showId: string) => {owed: boolean, reason: string}}
 */
function draftOwedReader({ shows, sentShows, reviews, now, newsletterIssues = [] }) {
  const missed = findMissedBroadcasts({ shows, sentShows, reviews, now, newsletterIssues, minAgeDays: -1, maxReportAgeDays: 36500 });
  const byId = new Map(missed.map((m) => [m.id, m]));
  return (showId) => {
    const m = byId.get(showId);
    if (!m) {
      // Absence from the report is only an exemption when the tracker actually considered the show and ruled it out
      // (opera, pre-pipeline, a transfer under the floor). A show it never looked at (missing row or date, not yet
      // 'open', category outside the broadcast markets) is unknown, and the grade keeps its miss (BRO-9217 review).
      const s = (shows || []).find((x) => x && x.id === showId);
      if (!s || !s.openingDate || s.status !== 'open' || !BROADCAST_CATEGORIES.has(s.category)) {
        return { owed: null, reason: 'the tracker could not judge this show (missing row, date, open status or market)' };
      }
      return { owed: false, reason: 'the tracker owes no draft for this show (opera, before the pipeline, or a transfer under the floor)' };
    }
    if (m.state === 'covered-by-roundup') return { owed: false, reason: 'covered by the weekly round-up' };
    return { owed: true, reason: m.readiness };
  };
}

module.exports = {
  draftOwedReader,
  skipReasonForRecord,
  STALE_DRAFT_MAX_ALERT_AGE_DAYS,
  summarizeMissedForHealth,
  countInFlightMissed,
  selectPageableStaleDrafts,
  findMissedBroadcasts,
  currentRunQualifies,
  classifyBroadcastState,
  classifyShowBroadcastState,
  sentOnSiblingRecord,
  isSideKey,
  keyShowIds,
  findSentRecord,
  applyLiveBroadcastStatus,
  wasCoveredByWeeklyRoundup,
  daysSinceOpening,
  hasCompletedBroadcast,
  BROADCAST_CATEGORIES,
  DEFAULT_MIN_AGE_DAYS,
  ALERT_MIN_AGE_DAYS,
  ALERT_STAGES,
  alertStageForAge,
  neverSentConditionKey,
  stagesToPage,
  stageAlertCopy,
  DEFAULT_MAX_REPORT_AGE_DAYS,
  BROADCAST_PIPELINE_EPOCH,
};
