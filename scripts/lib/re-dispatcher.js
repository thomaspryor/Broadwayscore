'use strict';

/**
 * re-dispatcher — pure decisions for scripts/cron-redispatch.js (BRO-4282).
 *
 * GitHub drops most of this repo's scheduled runs: on 2026-10-11/12 the
 * `*\/5` crons (vercel-deploy, demo-alias-watchdog) started 4-5 scheduled runs
 * a day, `*\/15` main-infra-rerun 3, hourly audit-aggregator-gap 4. Events
 * (push, workflow_run) are delivered reliably. check-cron-health.yml only
 * notices once a day (its own noon cron starts 15:30-20:00) and keys on the
 * last SUCCESS, so a dropped schedule waited up to a day for its one-shot
 * self-heal.
 *
 * This module is the registry-driven half: for every CRITICAL_CRONS entry in
 * check-cron-health.yml (the one registry of crons whose staleness matters),
 * dispatch the workflow when NO run of ANY event or status has been CREATED
 * within its band. A failing run counts as a run here on purpose: failures are
 * check-cron-health's job (it redispatches and pages); this only replaces runs
 * GitHub never created. The dispatched run itself resets the clock, so each
 * workflow gets at most one re-dispatch per band.
 *
 * OPT-IN, never opt-out: many critical crons branch on github.event_name or
 * github.event.schedule (alerts filed only on schedule, a full-corpus sweep on
 * a no-input dispatch, ...), so a plain dispatch is NOT a stand-in for their
 * scheduled run. A workflow joins by declaring a `redispatched` workflow_dispatch
 * input and making a run with redispatched=true behave like its scheduled run
 * (and be safe to repeat: check-cron-health's self-heal can still dispatch it
 * once more while this one is in flight). Optional `# redispatch-after-hours: N`
 * sets a tighter band than the paging band (never looser).
 * Optional `# redispatch-run-title: T` counts only runs titled T (run-name), for
 * a workflow file that also hosts other jobs.
 *
 * Optional `# redispatch-when-late: 23 10 * * * by 1h` (BRO-9749) is for a run
 * people wait for at a time of day. The band counts from the last run, so a
 * daily cron GitHub starts 7h late every day is never "overdue", and a weekly
 * one never can be. With this line the workflow is also due when nothing has
 * been created since the named cron last came round, N hours after that time.
 * Name ONE of the file's crons (the first of the day): GitHub's own late start
 * and any backup cron still arrive, so the run must be safe to repeat.
 */

const { expectedFireTimes } = require('./cron-fire-rate');

// Same entry grammar as audit-cron-health-coverage.js and check-cron-health.yml:
// "file.yml|max_hours|Friendly Name[|active_months]".
const ENTRY_RE = /"([a-z0-9-]+\.yml)\|(\d+)\|([^"|]+)(?:\|(\d+)-(\d+))?"/g;

const REDISPATCHED_INPUT_RE = /^\s+redispatched\s*:\s*$/m;
const RUN_TITLE_RE = /^\s*#\s*redispatch-run-title:\s*(\S.*?)\s*$/m;
const AFTER_HOURS_RE = /^\s*#\s*redispatch-after-hours:\s*(\d+(?:\.\d+)?)\b/m;

// Sizing rule (BRO-6751): must exceed the number of opted-in workflows with a
// band <= 1h. Those are due every 2nd-3rd sweep, so with the cap at or below
// their count, the 1h-band gap audit lost its slot ("over per-sweep cap 3",
// 2026-11-01 11:28Z) and waited another bucket. re-dispatcher.test.mjs checks
// the live registry against this rule. BRO-7402 widened the rule to bands <= 2h (the sort ranks by
// overdue/band, so 2h bands take the same slots) when the opening-window outlet poller joined at 2h: 7 such
// workflows (BRO-7934: the opening-night completeness check joined at 0.5h), so 8. BRO-8233: the
// show-refresh publisher joined at 0.5h (8 such workflows), so 9. BRO-9316: send-welcome-emails joined at
// 1h for the getting-started series (9 such workflows), so 10. BRO-9481: money-signup-notify and process-feedback joined at 1h
// (11 such workflows), so 12. BRO-9582: app-health-watch joined at 1h (12 such), so 16 for headroom.
const DEFAULT_MAX_PER_SWEEP = 16;
// The sweep runs on every main Test Suite completion (~100/day); at most one
// sweep per fixed window of this many minutes.
const DEFAULT_SWEEP_BUCKET_MIN = 30;

// Entries with their bands and seasons (automation-freeze.js parseCriticalCrons
// returns only the file names).
function parseCriticalCronEntries(checkCronHealthYaml) {
  const out = [];
  // Comment lines can quote example entries; only live array lines count.
  const body = String(checkCronHealthYaml || '')
    .split('\n')
    .filter((l) => !l.trim().startsWith('#'))
    .join('\n');
  for (const m of body.matchAll(ENTRY_RE)) {
    out.push({
      workflow: m[1],
      maxHours: Number(m[2]),
      name: m[3].trim(),
      months: m[4] ? [Number(m[4]), Number(m[5])] : null,
    });
  }
  return out;
}

function hasDispatchTrigger(yamlText) {
  return /^\s*workflow_dispatch\s*:/m.test(String(yamlText || ''));
}

// True when the workflow declares the `redispatched` dispatch input (opt-in).
function acceptsRedispatch(yamlText) {
  const y = String(yamlText || '');
  return hasDispatchTrigger(y) && REDISPATCHED_INPUT_RE.test(y);
}

// Band for re-dispatch: the paging band, or a tighter declared one.
function redispatchBandHours(yamlText, maxHours) {
  const m = String(yamlText || '').match(AFTER_HOURS_RE);
  const n = m ? Number(m[1]) : NaN;
  return Number.isFinite(n) && n > 0 && n < maxHours ? n : maxHours;
}

const WHEN_LATE_RE = /^\s*#\s*redispatch-when-late:\s*(\S+(?:\s+\S+){4})\s+by\s+(\d+(?:\.\d+)?)h\b/m;
const LATE_LOOKBACK_MS = 8 * 86400000; // covers daily and weekly crons, not monthly

// { cron, hours } from the redispatch-when-late line, or null.
function lateRule(yamlText) {
  const m = String(yamlText || '').match(WHEN_LATE_RE);
  return m && Number(m[2]) > 0 ? { cron: m[1].replace(/\s+/g, ' '), hours: Number(m[2]) } : null;
}

/** Hours since the named cron last came round, when it is `hours` past that time and nothing has run since; else null. */
function hoursLate(rule, lastCreatedMs, now) {
  const fires = expectedFireTimes([rule.cron], now - LATE_LOOKBACK_MS, now - rule.hours * 3600000 + 1);
  const fire = fires[fires.length - 1];
  return fire != null && lastCreatedMs < fire ? (now - fire) / 3600000 : null;
}

// A workflow that hosts several crons or on-demand jobs marks the runs that do
// its watched job with a run-name, and declares it: `# redispatch-run-title: X`
// (BRO-8882). null = every run of the file counts.
function redispatchRunTitle(yamlText) {
  const m = String(yamlText || '').match(RUN_TITLE_RE);
  return m ? m[1] : null;
}

// created_at of the newest run that did the watched job (runs newest first).
// With no titled run on the page, fall back to the newest run of any title:
// it still starts a recovery that never ran under the title, and any dispatch
// resets it, so a renamed title can never cause a dispatch every sweep.
function lastRunCreatedAt(runs, title = null) {
  const list = runs || [];
  const hit = (title && list.find((r) => r.display_title === title)) || list[0];
  return hit ? hit.created_at : null;
}

/**
 * The run list GitHub returns is sometimes hours or days out of date: on Dec 30
 * 2026, 18 of 123 re-dispatches replaced a run that had not been missed, and one
 * sent the weekly reader email a day early (BRO-10354). So everything that seems
 * overdue gets a second, date-filtered query for runs since the last one seen.
 * @param {Array<{created_at:string, display_title?:string}>} recentRuns  answer to that query
 * @param {string} lastCreatedAt  newest run the first list showed
 * @returns {string|null} created_at of a run the first list left out, or null
 */
function missedRun(recentRuns, lastCreatedAt, title = null) {
  const since = Date.parse(lastCreatedAt || '');
  if (!Number.isFinite(since)) return null;
  const hit = (recentRuns || []).find((r) => Date.parse(r.created_at) > since && (!title || r.display_title === title));
  return hit ? hit.created_at : null;
}

function inSeason(months, month) {
  if (!months) return true;
  return month >= months[0] && month <= months[1];
}

/**
 * @param {object} o
 * @param {Array<{workflow,maxHours,name,months}>} o.entries
 * @param {Record<string,{lastCreatedAt:string|null, error?:boolean}>} o.lastRuns  keyed by workflow file
 * @param {Record<string,string>} o.workflowYaml  file -> text (missing = workflow file gone)
 * @param {Record<string,string>} [o.states]  file -> GitHub workflow state ('active', 'disabled_manually', ...)
 * @param {number} [o.now]
 * @param {number} [o.maxPerSweep]
 * @returns {{dispatch: Array<{workflow,name,hoursSince,maxHours,late?:{cron,hours}}>, skipped: Array<{workflow,name,reason}>}}
 */
function decideRedispatches({ entries, lastRuns, workflowYaml, states = {}, now = Date.now(), maxPerSweep = DEFAULT_MAX_PER_SWEEP }) {
  const month = new Date(now).getUTCMonth() + 1;
  const due = [];
  const skipped = [];
  const seen = new Set();
  for (const e of entries) {
    if (seen.has(e.workflow)) continue;
    seen.add(e.workflow);
    const skip = (reason) => skipped.push({ workflow: e.workflow, name: e.name, reason });
    const yaml = workflowYaml[e.workflow];
    if (yaml == null) { skip('workflow file missing'); continue; }
    if (!inSeason(e.months, month)) { skip('out of season'); continue; }
    if (!hasDispatchTrigger(yaml)) { skip('no workflow_dispatch trigger'); continue; }
    if (!acceptsRedispatch(yaml)) { skip('not opted in (no redispatched input)'); continue; }
    // Disabled workflows are check-cron-health's to page about; dispatching
    // one fails, and re-enabling is an owner/session decision.
    if (states[e.workflow] && states[e.workflow] !== 'active') { skip(`state ${states[e.workflow]}`); continue; }
    const r = lastRuns[e.workflow];
    // A failed query is unknown, never "stale": treating it as stale would
    // dispatch every critical cron at once on one expired token.
    if (!r || r.error) { skip('run query failed'); continue; }
    // Never ran at all: nothing to compare against; check-cron-health pages it.
    if (!r.lastCreatedAt) { skip('no runs on record'); continue; }
    const ts = Date.parse(r.lastCreatedAt);
    if (!Number.isFinite(ts)) { skip('unparseable created_at'); continue; }
    const hoursSince = (now - ts) / 3600000;
    const band = redispatchBandHours(yaml, e.maxHours);
    // Feedback has a one-hour delivery target. Waiting the full hour before
    // checking misses that target by up to another sweep, even when the
    // dispatcher is healthy. Start looking one sweep earlier (BRO-9716).
    const dispatchAfter = e.workflow === 'process-feedback.yml'
      ? Math.min(band, DEFAULT_SWEEP_BUCKET_MIN / 60)
      : band;
    const rule = lateRule(yaml);
    let late = null;
    // One mistyped cron must not stop the sweep for every other workflow.
    try { late = rule && hoursLate(rule, ts, now); } catch (err) { skip(`bad redispatch-when-late line (${err.message})`); }
    if (late != null) {
      // Ranked by lateness against its own allowance: someone is waiting for this one.
      due.push({ workflow: e.workflow, name: e.name, hoursSince: Math.round(late * 10) / 10, maxHours: rule.hours, late: rule });
      continue;
    }
    if (hoursSince <= dispatchAfter) continue;
    due.push({ workflow: e.workflow, name: e.name, hoursSince: Math.round(hoursSince * 10) / 10, maxHours: band });
  }
  // Most overdue (relative to its own band) first; cap the burst so a GitHub
  // outage that starved everything does not add a wave of runs to the queue.
  due.sort((a, b) => b.hoursSince / b.maxHours - a.hoursSince / a.maxHours);
  for (const d of due.slice(maxPerSweep)) skipped.push({ workflow: d.workflow, name: d.name, reason: `over per-sweep cap ${maxPerSweep}` });
  return { dispatch: due.slice(0, maxPerSweep), skipped };
}

/**
 * True when this run should skip its sweep. Sweeps are bucketed into fixed
 * windows of `bucketMin`: only the first run created in a bucket sweeps. Keying
 * on "the previous run was recent" instead would let a steady stream of
 * throttled runs (each one itself recent) starve every later sweep.
 */
function shouldThrottle({ prevRunCreatedAt, myCreatedAt, bucketMin = DEFAULT_SWEEP_BUCKET_MIN }) {
  if (!prevRunCreatedAt || !myCreatedAt) return false;
  const a = Date.parse(prevRunCreatedAt);
  const b = Date.parse(myCreatedAt);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  const size = bucketMin * 60000;
  return Math.floor(a / size) === Math.floor(b / size);
}

// A workflow kept alive only by re-dispatch hides a dead schedule from
// check-cron-health (it keys on last success). Flag it when its newest
// event=schedule run is older than this, or it has none. BRO-8233: "none" is
// not dead yet while the workflow itself was registered under this many days
// ago (workflowCreatedAt, the workflows API's created_at); a brand-new cron
// would otherwise turn the first sweep that re-dispatches it red. Unknown
// workflowCreatedAt (API failed) keeps the old answer: dead.
const SCHEDULE_DEAD_DAYS = 7;
// BRO-9749: a run started because it was late can belong to a weekly cron, whose last one is a week old by
// definition, so those pass LATE_SCHEDULE_DEAD_DAYS (one whole week missed).
const LATE_SCHEDULE_DEAD_DAYS = 14;
function isScheduleDead(lastScheduleCreatedAt, now = Date.now(), workflowCreatedAt = null, deadDays = SCHEDULE_DEAD_DAYS) {
  if (!lastScheduleCreatedAt) {
    const born = workflowCreatedAt ? Date.parse(workflowCreatedAt) : NaN;
    return !(Number.isFinite(born) && now - born <= deadDays * 86400000);
  }
  const t = Date.parse(lastScheduleCreatedAt);
  return !Number.isFinite(t) || now - t > deadDays * 86400000;
}

module.exports = {
  missedRun,
  parseCriticalCronEntries,
  hasDispatchTrigger,
  acceptsRedispatch,
  redispatchBandHours,
  redispatchRunTitle,
  lateRule,
  lastRunCreatedAt,
  isScheduleDead,
  SCHEDULE_DEAD_DAYS,
  LATE_SCHEDULE_DEAD_DAYS,
  decideRedispatches,
  shouldThrottle,
  DEFAULT_MAX_PER_SWEEP,
  DEFAULT_SWEEP_BUCKET_MIN,
};
