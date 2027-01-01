/**
 * Pure planning logic for the opening-night automation freeze (BRO-934).
 * scripts/automation-freeze.js does the gh I/O; tests require() this directly.
 *
 * Freeze = `gh workflow disable` on non-critical cron / workflow_run workflows so a
 * manual-intervention night (2026-04-15: 5 orchestrator runs cancelled by hand) is not
 * fought by cascading automation. Never touches:
 *   - any workflow in check-cron-health.yml's CRITICAL_CRONS (cron-health pages on or
 *     self-heals a disabled critical cron, so disabling one would fight the monitor)
 *   - NEVER_FREEZE (the opening-night pipeline, landing, deploy, tests, the freeze itself)
 * Unfreeze re-enables ONLY what the freeze ledger says this freeze disabled, so
 * workflows disabled on purpose for other reasons stay disabled.
 *
 * BRO-8902 (Galileo post-mortem): the freeze is now driven by the press-night clock and is safe to automate.
 *   - Ledger v2 holds an ABSOLUTE expiry and a write-ahead `pending` list, saved to a durable git branch before
 *     and after every disable (scripts/lib/freeze-ledger-store.js), so a killed run never strands a disabled workflow.
 *   - Freezing while frozen EXTENDS to the later expiry (overlapping nights), clamped to MAX_FREEZE_HOURS after the
 *     first freeze so a stuck freeze always ends.
 *   - planClockFreeze() decides freeze / extend / unfreeze from the ONE press-night window (press-night-clock.js
 *     pressNightWindow, BRO-8907). No second window or offset lives here.
 *   - Critical crons: normally never frozen. PRESS_NIGHT_FREEZABLE_CRITICAL may be frozen only when no West End
 *     press night is active (they feed West End aggregators); reddit-engagement-digest is never frozen because its
 *     hourly drafter writes the owner's opening-night Reddit drafts.
 */
'use strict';

const clock = require('./press-night-clock.js');

const NEVER_FREEZE = new Set([
  'automation-freeze.yml',
  'land.yml',
  'land-retry-cancelled.yml',
  'test.yml',
  'vercel-deploy.yml',
  'rebuild-reviews.yml',
  'rebuild-fast.yml',
  'collect-review-texts.yml',
  'gather-reviews.yml',
  'enrich-reviews.yml',
  'update-show-status.yml',
  'opening-night-orchestrator.yml',
  'opening-night-poller.yml',
  'opening-night-broadcast.yml',
  'opening-night-stage-alert.yml',
  'llm-ensemble-score.yml',
  'check-cron-health.yml',
  'aggregator-url-watcher.yml', // dispatches opening-night-poller with override URLs
  'opening-digest.yml',
  'check-push-ledger.yml', // re-verifies CI pushes (the thing a freeze night leans on)
  'sync-followers.yml', // BRO-9195: sync sends no email and delayed crons can fall inside the freeze
  // BRO-8902: its hourly `41 * * * *` drafter emails the owner's opening-night Reddit drafts and their score updates
  // (BRO-6634). The hourly `due` job is cheap; only the draft job spends, and only when something is due. A human
  // disabled it on Galileo night; the decision here is to leave it running.
  'reddit-engagement-digest.yml',
  // BRO-8902 second-opinion: infrastructure a weekly automatic freeze must never switch off. cron-redispatch is the
  // self-heal for the very crons a freeze touches; the drains/proof/prune/watchdog jobs keep the board, landing and
  // demo alias honest; the lane recording jobs belong to the opening-night lane.
  'cron-redispatch.yml',
  'daily-digest.yml',
  'landed-change-proof.yml',
  'land-ref-prune.yml',
  'linear-decision-reply-drain.yml',
  'linear-unpark-drain.yml',
  'lane-recording-import.yml',
  'lane-rehearsal-recorded.yml',
  'demo-alias-watchdog.yml',
]);

// BRO-8902: critical crons (check-cron-health CRITICAL_CRONS) a Broadway-only press night may freeze. All three are
// weekly Sunday crons that collide with Sunday press nights; each feeds aggregator/audience data, not the review
// pipeline. update-theatr and recover-explicit-ratings read West End sources (recover-explicit-ratings takes
// --market=west-end), so while ANY West End or Off-West-End night is active they keep running. Missed runs are
// dispatched once after the unfreeze (catch-up), and their cron-health bands (192-200h) outlast the freeze.
const PRESS_NIGHT_FREEZABLE_CRITICAL = new Set([
  'update-mezzanine.yml',
  'update-theatr.yml',
  'recover-explicit-ratings.yml',
]);

// BRO-9507/9508: daily discovery crons that joined CRITICAL_CRONS only so cron-redispatch replaces their dropped
// runs. Before that every freeze (clock or manual, any market) paused them, and it still does: their scraper spend
// and gather-reviews slots (historical-backfill dispatches a 10-shard slice) stay off every frozen night. Their 60h
// cron-health bands outlast a MAX_FREEZE_HOURS freeze, and cron-redispatch skips a disabled workflow.
// Same accepted trade-off as PRESS_NIGHT_FREEZABLE_CRITICAL: check-cron-health's ledger read fails OPEN (step 0b), so
// a failed fetch during a freeze reports these as disabled rather than hiding a real disable.
const ALWAYS_FREEZABLE_CRITICAL = new Set([
  'poll-loureviews.yml',
  'promote-we-aggregator.yml',
  'collect-talkinbroadway-index.yml',
  'discover-tour-stop-reviews.yml',
  'discover-regional-serp-reviews.yml', // BRO-10446: daily since Jan 2027
  'historical-backfill.yml',
  'scrape-new-aggregators.yml',
  'collect-outlet-reviews.yml', // BRO-8882: joined for its daily expected-critics recovery; also hosts the weekly SERP collection
]);

// Anything named opening-night-* is part of the pipeline: never frozen, even when added later.
const NEVER_FREEZE_PATTERN = /^opening-night/;

const MAX_FREEZE_HOURS = 24;

// Filenames listed in check-cron-health.yml's CRITICAL_CRONS="file|hours|name" entries.
function parseCriticalCrons(checkCronHealthYaml) {
  const out = new Set();
  for (const m of String(checkCronHealthYaml).matchAll(/^\s*"([\w.-]+\.ya?ml)\|\d+\|/gm)) out.add(m[1]);
  return out;
}

// workflows: output of workflow-dependency-graph.loadWorkflows. state: Map file -> 'active'|...
// opts.pressNight: true when the caller is the press-night clock (allow-listed critical crons become freezable);
// opts.westEndActive: a West End / Off-West-End night is active, so those crons keep running.
function planFreeze(workflows, criticalCrons, stateByFile, opts = {}) {
  const targets = [];
  const skipped = [];
  for (const w of workflows) {
    if (!w.triggers.schedule && w.triggers.workflowRun.length === 0) continue;
    if (NEVER_FREEZE.has(w.file) || NEVER_FREEZE_PATTERN.test(w.file)) { skipped.push({ file: w.file, why: 'never-freeze' }); continue; }
    if (criticalCrons.has(w.file) && !ALWAYS_FREEZABLE_CRITICAL.has(w.file)) {
      if (!PRESS_NIGHT_FREEZABLE_CRITICAL.has(w.file)) { skipped.push({ file: w.file, why: 'critical-cron' }); continue; }
      if (!opts.pressNight) { skipped.push({ file: w.file, why: 'critical-cron' }); continue; }
      if (opts.westEndActive) { skipped.push({ file: w.file, why: 'critical-west-end-night' }); continue; }
    }
    const st = stateByFile ? stateByFile.get(w.file) : 'active';
    if (st !== 'active') { skipped.push({ file: w.file, why: `state:${st || 'unknown'}` }); continue; }
    targets.push(w.file);
  }
  return { targets, skipped };
}

// BRO-8902 smoke-test subset: a manual freeze may name the exact workflows (`only`). Every name must already be a
// planned target, so NEVER_FREEZE, CRITICAL_CRONS, non-active and unknown files are rejected, never frozen.
function restrictToOnly(targets, only) {
  const want = [...new Set((only || []).map((s) => String(s).trim()).filter(Boolean))];
  if (!want.length) {
    // A subset was supplied (e.g. " " or ",,") but names nothing: refuse, never widen to the full set.
    return only && only.length ? { targets: [], rejected: ['(subset names no workflow)'] } : { targets, rejected: [] };
  }
  const have = new Set(targets);
  return { targets: want.filter((f) => have.has(f)), rejected: want.filter((f) => !have.has(f)) };
}

function clampHours(h) {
  const n = Number(h);
  if (!Number.isFinite(n) || n <= 0) return 8;
  return Math.min(n, MAX_FREEZE_HOURS);
}

const HOUR = 3600e3;
const STUCK_GRACE_MIN = 60;

const toMs = (t) => (t instanceof Date ? t.getTime() : typeof t === 'number' ? t : Date.parse(t));

/** Back-compat builder (v1 shape plus the v2 fields). Prefer beginFreeze. */
function buildLedger({ disabled, hours, now, by }) {
  const start = new Date(toMs(now));
  return {
    version: 2,
    status: 'frozen',
    frozenAt: start.toISOString(),
    expiresAt: new Date(start.getTime() + clampHours(hours) * HOUR).toISOString(),
    by: by || 'unknown',
    source: 'manual',
    pending: [],
    disabled: [...disabled].sort(),
  };
}

const uniqSorted = (a) => [...new Set(a)].sort();
const isFrozen = (l) => !!l && l.status === 'frozen';

/**
 * Start or EXTEND a freeze. A frozen ledger keeps its frozenAt, keeps what it already disabled, and moves to the
 * later absolute expiry (never earlier, never past frozenAt + MAX_FREEZE_HOURS). New targets go in `pending` before
 * anything is disabled (write-ahead): unfreeze enables pending + disabled, so a run killed between the two never
 * strands a workflow. Returns {ledger, extended, clamped}.
 */
function beginFreeze(prev, { targets, expiresAtMs, now, by, source = 'manual', showIds = [] }) {
  const nowMs = toMs(now);
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) throw new Error('freeze expiry must be a future absolute time');
  const live = isFrozen(prev);
  // A live ledger already past its (clamped) expiry still owns its workflows, but the new freeze gets a fresh 24h cap
  // from now: otherwise the cap lands in the past and the next auto run releases the freeze that was just extended.
  const stale = live && Date.parse(prev.frozenAt) + MAX_FREEZE_HOURS * HOUR <= nowMs;
  const frozenMs = live && !stale ? Date.parse(prev.frozenAt) : nowMs;
  const cap = frozenMs + MAX_FREEZE_HOURS * HOUR;
  const wanted = live && !stale ? Math.max(Date.parse(prev.expiresAt) || 0, expiresAtMs) : expiresAtMs;
  const expiresMs = Math.min(wanted, cap);
  const disabled = live ? [...(prev.disabled || [])] : [];
  const pending = uniqSorted([...(live ? prev.pending || [] : []), ...targets].filter((f) => !disabled.includes(f)));
  return {
    extended: live && expiresMs > Date.parse(prev.expiresAt),
    clamped: wanted > cap,
    ledger: {
      version: 2,
      status: 'frozen',
      frozenAt: new Date(frozenMs).toISOString(),
      expiresAt: new Date(expiresMs).toISOString(),
      by: (live && prev.by) || by || 'unknown',
      source: live ? (prev.source === 'manual' || source === 'manual' ? 'manual' : 'clock') : source,
      showIds: uniqSorted([...(live ? prev.showIds || [] : []), ...showIds]),
      updatedAt: new Date(nowMs).toISOString(),
      pending,
      disabled: uniqSorted(disabled),
    },
  };
}

/** `file` is now confirmed disabled (pending -> disabled). */
function recordDisabled(ledger, file) {
  return { ...ledger, pending: (ledger.pending || []).filter((f) => f !== file), disabled: uniqSorted([...(ledger.disabled || []), file]) };
}

/** `file` could not be disabled: it was never disabled, so drop it from pending. */
function recordFailedDisable(ledger, file) {
  return { ...ledger, pending: (ledger.pending || []).filter((f) => f !== file) };
}

/** Partial release (a West End night began): only `files` that were really enabled leave the ledger; the freeze stays live. */
function releaseSome(ledger, files, now) {
  const gone = new Set(files);
  return {
    ...ledger,
    pending: (ledger.pending || []).filter((f) => !gone.has(f)),
    disabled: (ledger.disabled || []).filter((f) => !gone.has(f)),
    updatedAt: new Date(toMs(now)).toISOString(),
  };
}

/** Everything unfreeze must re-enable: confirmed plus in-flight. */
function ledgerFiles(ledger) {
  return isFrozen(ledger) ? uniqSorted([...(ledger.disabled || []), ...(ledger.pending || [])]) : [];
}

// What `unfreeze` / `auto` should re-enable. Auto only acts once the ledger has expired.
function planUnfreeze(ledger, { now, auto }) {
  if (!isFrozen(ledger)) return { enable: [], reason: 'not-frozen' };
  if (auto && toMs(now) < Date.parse(ledger.expiresAt)) return { enable: [], reason: 'not-expired' };
  return { enable: ledgerFiles(ledger), reason: auto ? 'expired' : 'manual' };
}

/** After an unfreeze attempt: what stays frozen (failed enables) or the released ledger. */
function finishUnfreeze(ledger, { stillDisabled, now }) {
  const at = new Date(toMs(now)).toISOString();
  if (stillDisabled.length) return { ...ledger, pending: [], disabled: uniqSorted(stillDisabled), updatedAt: at };
  return { ...ledger, status: 'released', releasedAt: at, updatedAt: at, releasedFiles: ledgerFiles(ledger), pending: [], disabled: [] };
}

/** True when a frozen ledger is still holding workflows STUCK_GRACE_MIN after its expiry (unfreeze failed or never ran). */
function stuckFreeze(ledger, nowMs, graceMin = STUCK_GRACE_MIN) {
  if (!isFrozen(ledger) || !ledgerFiles(ledger).length) return { stuck: false };
  const lateMin = Math.floor((nowMs - Date.parse(ledger.expiresAt)) / 60000);
  return lateMin >= graceMin ? { stuck: true, lateMin, files: ledgerFiles(ledger) } : { stuck: false, lateMin };
}

/**
 * BRO-9000: should a frequent, never-frozen workflow (vercel-deploy.yml's preflight) dispatch `automation-freeze.yml
 * action=clock` now? The freeze workflow's own backstop cron is throttled by GitHub to every 8-12h, so an expired freeze
 * whose release dispatch failed could hold ~130 workflows disabled for most of a day. Kick only when the ledger is frozen
 * and past expiry (+ KICK_GRACE_MIN, so the press-night clock's own release goes first), no freeze run is in flight, the
 * last one is older than KICK_COOLDOWN_MIN. After KICK_MAX freeze runs since expiry the cooldown widens to
 * KICK_SLOW_COOLDOWN_MIN (= STUCK_GRACE_MIN): a freeze the clock cannot resolve (an expired ledger inside an active
 * press-night window in shadow mode plans `extend`, not a release; an enable that keeps failing) costs one run an hour,
 * and each of those runs evaluates stuckFreeze, so the STUCK FREEZE page still fires without the throttled cron.
 * Concurrent callers may both kick: the freeze workflow's concurrency group collapses them to one pending run.
 * runs: [{status, created_at}] of automation-freeze.yml, any order. Pure.
 */
const KICK_GRACE_MIN = 2;
const KICK_COOLDOWN_MIN = 10;
const KICK_MAX = 3;
const KICK_SLOW_COOLDOWN_MIN = STUCK_GRACE_MIN;
const IN_FLIGHT = new Set(['queued', 'in_progress', 'waiting', 'pending', 'requested']);
function planExpiryKick({ ledger, nowMs, runs = [] }) {
  if (!isFrozen(ledger)) return { kick: false, reason: 'not-frozen' };
  const expMs = Date.parse(ledger.expiresAt);
  if (!Number.isFinite(expMs)) return { kick: false, reason: 'expiry-unreadable' };
  if (nowMs < expMs + KICK_GRACE_MIN * 60000) return { kick: false, reason: 'not-expired' };
  if (runs.some((r) => IN_FLIGHT.has(r.status))) return { kick: false, reason: 'freeze-run-in-flight' };
  const created = runs.map((r) => Date.parse(r.created_at)).filter(Number.isFinite);
  const sinceExpiry = created.filter((t) => t >= expMs).length;
  const slow = sinceExpiry >= KICK_MAX;
  const coolMin = slow ? KICK_SLOW_COOLDOWN_MIN : KICK_COOLDOWN_MIN;
  if (created.some((t) => nowMs - t < coolMin * 60000)) return { kick: false, reason: slow ? 'slow-cooldown' : 'cooldown' };
  return { kick: true, reason: slow ? 'expired-unreleased-slow' : 'expired-unreleased', lateMin: Math.floor((nowMs - expMs) / 60000), sinceExpiry };
}

/**
 * The press-night clock's decision, from the shared window (pressNightWindow, window 'protect': embargo -3h .. +6h).
 * Scope is the window's own: Broadway always; any other category only when 2+ shows share the night, so an
 * Off-Broadway-only night never freezes. Returns
 *   {action:'freeze'|'extend'|'unfreeze'|'hold'|'noop', expiresAtMs?, showIds, westEndActive, releaseCritical, reason}
 * Unknown calendar (shows unreadable, or a Broadway show with no usable embargo): never START a freeze (disabling blind
 * is the harmful direction) and never release a live one early; its absolute expiry and the hard max still end it.
 * A clock freeze ends the moment the window is clear (an embargo moved or the show closed); a manual freeze only at expiry.
 */
function planClockFreeze({ shows, ledger, nowMs }) {
  const win = clock.pressNightWindow(shows, nowMs, { window: 'protect' });
  const all = clock.pressNightWindow(shows, nowMs, { window: 'protect', scope: 'all' });
  // An unreadable West End embargo (all.state 'unknown') counts as a West End night: the safe direction keeps those crons running.
  const westEndActive = all.state === 'unknown' || (Array.isArray(all.nights) && all.nights.some((n) => clock.MARKET_FOR[n.category] === 'west-end'));
  const frozen = isFrozen(ledger);
  const out = (o) => ({ showIds: [], westEndActive, releaseCritical: [], ...o });
  if (win.state === 'active') {
    const span = win.spans.reduce((a, b) => (b.endMs > a.endMs ? b : a), win.spans[0]);
    const showIds = uniqSorted(win.nights.map((n) => n.showId));
    const releaseCritical = frozen && westEndActive ? (ledgerFiles(ledger).filter((f) => PRESS_NIGHT_FREEZABLE_CRITICAL.has(f))) : [];
    if (!frozen) return out({ action: 'freeze', expiresAtMs: span.endMs, showIds, reason: 'press-night-window-active' });
    const later = span.endMs > Date.parse(ledger.expiresAt);
    return out({ action: later ? 'extend' : 'noop', expiresAtMs: Math.max(span.endMs, Date.parse(ledger.expiresAt)), showIds, releaseCritical, reason: later ? 'later-night-extends' : 'already-covered' });
  }
  if (win.state === 'unknown') {
    if (frozen && nowMs >= Date.parse(ledger.expiresAt)) return out({ action: 'unfreeze', reason: 'expired-calendar-unknown' });
    return out({ action: 'hold', reason: 'calendar-unknown', showIds: win.skipped });
  }
  // clear
  if (frozen) {
    const expired = nowMs >= Date.parse(ledger.expiresAt);
    if (expired || ledger.source === 'clock') return out({ action: 'unfreeze', reason: expired ? 'expired' : 'window-clear' });
    return out({ action: 'noop', reason: 'manual-freeze-not-expired' });
  }
  return out({ action: 'noop', reason: 'no-press-night' });
}

const CATCH_UP_CAP = 20; // the account cap is 40 running jobs: a post-window flood of dispatches would recreate the queue

// BRO-9147: GitHub starts some crons 7-9h late, and a run delayed into a freeze is dropped, so the fire BEFORE the
// freeze never ran and the release never replayed it (it only looked inside [frozenAt, now]). A workflow opts in to a
// wider, per-fire check by declaring a boolean workflow_dispatch input `catch_up` (and giving every required input a
// default); the catch-up dispatch then passes catch_up=true so the workflow can keep its paid steps off.
const CATCH_UP_LOOKBACK_MS = 10 * HOUR;
const CATCH_UP_INPUT = 'catch_up';

/**
 * Parse a workflow's workflow_dispatch inputs. Returns {catchUpInput, requiredInputs}. YAML is parsed with js-yaml
 * (`on` can load as the string "on" or boolean true); when it cannot be parsed the answer is the conservative one:
 * not opted in, and any `required: true` text blocks a bare dispatch (never guess an input name: GitHub 422s unknown ones).
 */
function dispatchInputInfo(text) {
  const fallback = { catchUpInput: false, requiredInputs: /required:\s*true/.test(text || '') };
  let doc;
  try { doc = require('js-yaml').load(String(text || '')); } catch { return fallback; }
  if (!doc || typeof doc !== 'object') return fallback;
  const on = doc.on !== undefined ? doc.on : doc[true];
  const wd = on && typeof on === 'object' ? on.workflow_dispatch : null;
  const inputs = wd && typeof wd === 'object' && wd.inputs && typeof wd.inputs === 'object' ? wd.inputs : {};
  const decl = inputs[CATCH_UP_INPUT];
  const catchUpInput = !!decl && decl.type === 'boolean';
  const requiredInputs = Object.values(inputs).some((i) => i && i.required === true && (i.default === undefined || i.default === null));
  return { catchUpInput, requiredInputs: catchUpInput ? requiredInputs : fallback.requiredInputs };
}

/**
 * One catch-up dispatch for each re-enabled workflow whose schedule was swallowed: it has a cron, a cron fire time fell
 * inside the freeze window [fromMs, toMs), it can be dispatched with no required input, and it had no run created
 * since the freeze began. workflow_run-only workflows follow their upstream and are left alone. At most CATCH_UP_CAP
 * per release (the rest wait for their own next cron). runsSinceFrozen: Map file -> runs created at/after frozenAt;
 * cronsByFile: Map file -> cron expressions; fires(exprs, fromMs, toMs) -> fire times (cron-fire-rate.expectedFireTimes).
 *
 * Opted-in workflows (w.catchUpInput) differ (BRO-9147): the window starts CATCH_UP_LOOKBACK_MS before the freeze, and
 * coverage is per fire: the LATEST fire in the window is covered only when the workflow's last non-cancelled run was
 * created at/after it. lastRunMs: Map file -> epoch ms | 0 (never ran) | 'unknown' (API error: covered, never dispatch
 * on doubt). Opted-in targets come first so the cap never cuts them. targets: [{file, catchUpInput}].
 */
const CATCH_UP_NEVER = /broadcast|newsletter|email|mail|social|digest|reddit|notif|welcome|^send-/i;
// A file name misses jobs like money-welcome.yml or btc-results-preview.yml (BRO-8902 drill 2026-12-08), so the
// workflow's own text counts too: running any scripts/send-*.js, or a script that emails readers, is a send path.
const SENDS_TO_PEOPLE_TEXT = /scripts\/(?:lib\/)?(?:send-[\w-]+|[\w-]*welcome[\w-]*|notify-feedback-outcomes)\.js/;
// Not keyed on RESEND_API_KEY etc.: owner alerts hold the same keys, so 69 of 133 freeze targets matched and weekly
// jobs would skip a week after every freeze (ship-check 2026-12-08). The test walks every real send-* workflow instead.
function sendsToPeople(file, text) { return CATCH_UP_NEVER.test(file) || SENDS_TO_PEOPLE_TEXT.test(text || ''); }
function catchUpTargets({ released, workflows, runsSinceFrozen, cronsByFile, fromMs, toMs, fires, lastRunMs, cap = CATCH_UP_CAP }) {
  const byFile = new Map(workflows.map((w) => [w.file, w]));
  const optedIn = (f) => !!(byFile.get(f) && byFile.get(f).catchUpInput);
  const ordered = [...released.filter(optedIn), ...released.filter((f) => !optedIn(f))];
  const out = [];
  const skipped = [];
  for (const f of ordered) {
    const w = byFile.get(f);
    if (!w) { skipped.push({ file: f, why: 'workflow-gone' }); continue; }
    if (!w.triggers.schedule) { skipped.push({ file: f, why: 'no-schedule' }); continue; }
    if (!w.triggers.dispatch) { skipped.push({ file: f, why: 'not-dispatchable' }); continue; }
    if (w.requiredInputs) { skipped.push({ file: f, why: 'required-inputs' }); continue; }
    if (w.sendsToPeople || CATCH_UP_NEVER.test(f)) { skipped.push({ file: f, why: 'sends-to-people' }); continue; } // rule 17: a catch-up never fires email, broadcast or social sends
    const wide = !!w.catchUpInput && cronsByFile && fires && lastRunMs && lastRunMs.has(f);
    if (wide) {
      const exprs = cronsByFile.get(f) || [];
      const fl = exprs.length ? fires(exprs, fromMs - CATCH_UP_LOOKBACK_MS, toMs) : [];
      if (!fl.length) { skipped.push({ file: f, why: 'no-cron-fire-in-window' }); continue; }
      const last = lastRunMs.get(f);
      if (last === 'unknown' || last >= Math.max(...fl)) { skipped.push({ file: f, why: 'ran-after-last-fire' }); continue; }
    } else {
      if ((runsSinceFrozen.get(f) || 0) > 0) { skipped.push({ file: f, why: 'ran-during-freeze' }); continue; }
      if (cronsByFile && fires) {
        const exprs = cronsByFile.get(f) || [];
        if (!exprs.length || fires(exprs, fromMs, toMs).length === 0) { skipped.push({ file: f, why: 'no-cron-fire-in-window' }); continue; }
      }
    }
    if (out.length >= cap) { skipped.push({ file: f, why: 'over-cap' }); continue; }
    out.push({ file: f, catchUpInput: !!w.catchUpInput });
  }
  return { targets: out, skipped };
}

/**
 * Daily audit: a workflow GitHub reports as manually disabled that no live freeze ledger entry explains.
 * states: Map file -> state; exempt: Set of files disabled on purpose (.github/freeze-audit-exempt.txt).
 * Returns {unexplained, explained}. Never treats an unreadable ledger as empty: the caller passes ledgerKnown=false and gets {unknown:true}.
 */
function auditDisabled({ states, ledger, exempt = new Set(), ledgerKnown = true }) {
  if (!ledgerKnown) return { unknown: true, unexplained: [], explained: [] };
  const held = new Set(ledgerFiles(ledger));
  const unexplained = [];
  const explained = [];
  for (const [file, st] of states) {
    if (st !== 'disabled_manually') continue;
    if (held.has(file) || exempt.has(file)) explained.push(file); else unexplained.push(file);
  }
  return { unknown: false, unexplained: unexplained.sort(), explained: explained.sort() };
}

module.exports = {
  sendsToPeople,
  auditDisabled, releaseSome,
  NEVER_FREEZE, NEVER_FREEZE_PATTERN, PRESS_NIGHT_FREEZABLE_CRITICAL, ALWAYS_FREEZABLE_CRITICAL, MAX_FREEZE_HOURS, STUCK_GRACE_MIN,
  parseCriticalCrons, planFreeze, restrictToOnly, clampHours, buildLedger, beginFreeze, recordDisabled, recordFailedDisable, ledgerFiles,
  planUnfreeze, finishUnfreeze, stuckFreeze, planClockFreeze, planExpiryKick, KICK_GRACE_MIN, KICK_COOLDOWN_MIN, KICK_MAX, KICK_SLOW_COOLDOWN_MIN, catchUpTargets, CATCH_UP_CAP, CATCH_UP_LOOKBACK_MS, dispatchInputInfo,
};
