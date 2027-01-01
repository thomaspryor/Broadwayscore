'use strict';
/**
 * gap-recovery-nightly.js — pure pieces of the nightly review-text recovery
 * job (BRO-7171 Stage 3): the nightly summary row, the ACTION alerts, and the
 * one aggregated owner digest line.
 *
 * Why a committed jsonl row and not owner-alert-router: the owner's morning
 * digest is sent from GitHub Actions (morning-digest-action.yml, since
 * 2026-11-02) on a fresh public-repo checkout. It cannot see the Mac or the
 * private review-texts repo, and the router's digest queue
 * (data/audit/alert-digest-queue.json) is a tracked non-jsonl file that
 * sync-audit-checkout.sh resets on the Mac and only CI's health-check drains.
 * So the nightly job appends ONE counts-only row per night to
 * data/audit/gap-recovery-nightly.jsonl (merge=union) and publishes it; the
 * digest renders the latest row. Alerts live on that row, so an alert shows
 * every morning while its condition holds and stops when it clears: durable
 * and consumed, with no queue to drain.
 *
 * Row: { ts, runId, status: 'ran'|'dry_run'|'disabled'|'busy'|'failed',
 *        openTotal, openRecent, needsDecision, attempted, accepted, recovered,
 *        byStrategy, reopened, pendingStuck, authFailedStreak, ceiling,
 *        ceilingHit, pushFailed, alerts: [{key, text}] }
 */

const fs = require('fs');
const path = require('path');

const NIGHTLY_REL = path.join('data', 'audit', 'gap-recovery-nightly.jsonl');
const DEFAULT_NIGHTLY_CEILING = 60;
const PENDING_STUCK_HOURS = 24;
// Same set as gap-recovery-ledger INERT_STRATEGIES (parity-tested). Not
// required from there: the morning digest loads this file and must stay on
// node built-ins (the ledger pulls review-guards -> scraper -> playwright).
const INERT = new Set(['URL_FIND_PROBE']);
const { compareRows } = require('./gap-recovery-row-order');
const AUTH_STREAK_ALERT = 2;
// BRO-7944: 26h. Run ~02:30 ET, digest ~08:00 ET (normal age ~6h): no row in 26h means a night was missed
// (2026-11-20 was missed silently; launchctl showed runs=0), and yesterday must not show as today.
const STALE_ROW_HOURS = 26;
const ZERO_YIELD_NIGHTS = 3;

// Skip reasons that mean a strategy has used up its tries (review-guards
// shouldRetryFetch / shouldRetryUrlDiscovery), as opposed to a cooldown.
// superseded_at_url: another writer's newer text at this url stands (gap-recovery-ledger).
// lost_loop_at_url: our free-fetch accepts at this url keep being undone (BRO-7171).
// BRO-8736: one list, owned by gap-open-disposition (it used to be a second, narrower copy here).
const EXHAUSTED_REASONS = new Set(require('./gap-open-disposition').ROUTE_SPENT_SKIPS);

function nightlyPathDefault(root = path.join(__dirname, '..', '..')) {
  return process.env.GAP_RECOVERY_NIGHTLY_PATH || path.join(root, NIGHTLY_REL);
}

function readNightlyRows(file = nightlyPathDefault()) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { const j = JSON.parse(line); if (j && j.ts && j.status) out.push(j); } catch { /* torn line */ }
  }
  // merge=union appends the other side's rows after ours: order by ts.
  return foldCatchUps(out.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts)));
}

/**
 * BRO-10359: one row a night for every reader. A catch-up round (row.catchupOf = the night's runId) is added to the run it
 * follows: what it tried and recovered is summed, what is left is the latest count. Read as separate rows, one night
 * would count as several in every "N nights in a row" rule (lost login, zero yield, stall) and in the digest's
 * "than the night before". Pure.
 */
const CATCHUP_SUMMED = ['attempted', 'accepted', 'recovered', 'landedNoTierGain', 'reopened', 'superseded', 'removed'];
const CATCHUP_LATEST = ['openArchive', 'openTotal', 'openRecent', 'needsDecision', 'openLive', 'openRecentRecheck', 'openAwaitingOwner', 'openParkedLowImpact', 'terminal', 'excludedRecords', 'openActionable', 'parked', 'openWaiting', 'pendingStuck', 'pendingStuckFiles', 'timeBudgetHit', 'pushFailed', 'outletFloors', 'backlogForecast', 'backlogForecastNotes'];
const CATCHUP_NIGHT_PACED = ['paid-fetch-queue', 'wayback-prefix-queue'];
function foldCatchUps(rows) {
  const out = [];
  const seen = new Set();
  for (const r of rows || []) {
    if (!r || !r.catchupOf) { out.push(r); continue; }
    if (seen.has(r.runId)) continue; // the ledger can hold a row twice
    seen.add(r.runId);
    const at = out.findLastIndex((x) => x && x.runId === r.catchupOf);
    if (at < 0) continue; // its night is not in this file: a round alone is not a night
    if (r.status !== 'ran') continue; // a dropped or failed round takes nothing from the night that ran
    const night = { ...out[at], ownAccepted: out[at].ownAccepted ?? out[at].accepted, catchupRounds: (out[at].catchupRounds || 0) + 1 };
    for (const k of CATCHUP_SUMMED) if (Number.isFinite(r[k])) night[k] = (Number(night[k]) || 0) + r[k];
    for (const k of CATCHUP_LATEST) if (r[k] !== undefined && r[k] !== null) night[k] = r[k];
    // A round runs with paid fetching off and a 5-minute archive lane, so its pace for those queues is the round's, not the
    // night's: Dec 31 2026 read "54 paid tries, about 54 days" for a queue the night empties in 2. Keep the night's verdict.
    if (Array.isArray(r.backlogForecast) && Array.isArray(out[at].backlogForecast)) {
      const nights = new Map(out[at].backlogForecast.map((f) => [f.name, f]));
      // A queue that grew since is measured again: the night's verdict was about a smaller one.
      const paced = (f) => CATCHUP_NIGHT_PACED.includes(f.name) && nights.has(f.name) && !(f.size > nights.get(f.name).size);
      night.backlogForecast = r.backlogForecast.map((f) => (paced(f) ? nights.get(f.name) : f));
    }
    night.byStrategy = { ...night.byStrategy };
    for (const [k, v] of Object.entries(r.byStrategy || {})) {
      const o = night.byStrategy[k];
      night.byStrategy[k] = o ? { ...o, attempted: (o.attempted || 0) + (v.attempted || 0), accepted: (o.accepted || 0) + (v.accepted || 0) } : v;
    }
    // The first run's "ran out of time" is answered by the rounds: only the last one can still say it.
    const later = r.alerts || [];
    night.alerts = [...(night.alerts || []).filter((a) => !['time_budget_hit', 'ceiling_hit'].includes(a.key) && !later.some((b) => b.key === a.key)), ...later];
    out[at] = night;
  }
  // The first run judged "not shrinking" on its own count: judge the last night again on the count its rounds left.
  const last = out[out.length - 1];
  if (last && last.catchupRounds) {
    const again = require('./gap-nightly-health').progressAlert(out, Date.parse(last.ts));
    last.alerts = [...last.alerts.filter((a) => a.key !== 'backlog_not_shrinking'), ...(again ? [again] : [])];
  }
  return out;
}

function appendNightlyRow(row, file = nightlyPathDefault()) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(row) + '\n');
}

/** Nightly accepted-review ceiling (configurable; conservative first-week default). */
function nightlyCeiling(env = process.env) {
  const s = String(env.GAP_RECOVERY_NIGHTLY_CEILING || '').trim();
  return /^\d+$/.test(s) ? Number(s) : DEFAULT_NIGHTLY_CEILING;
}

// BRO-8735: a ceiling that keeps binding raises itself. The ceiling limits recovered reviews,
// not spend (SERP_QUERY_BUDGET / BD_REQ_BUDGET cap that), so a binding ceiling is lost throughput.
// Nov 22 - Dec 3 2026 it bound 5 of 8 run nights at 60 with only a passive digest line.
const CEILING_AUTO_FACTOR = 1.5;
const CEILING_AUTO_WINDOW = 3; // last N run nights ...
const CEILING_AUTO_HITS = 2; // ... of which this many hit the ceiling
const DEFAULT_CEILING_MAX = 1000;
// Headroom over the fastest observed accept rate when sizing what TIME_BUDGET_MIN allows.
const TIME_CAP_HEADROOM = 2;

/** Hard max for the auto-raised ceiling (GAP_RECOVERY_NIGHTLY_CEILING_MAX, default 1000). */
function nightlyCeilingMax(env = process.env) {
  const s = String(env.GAP_RECOVERY_NIGHTLY_CEILING_MAX || '').trim();
  return /^\d+$/.test(s) && Number(s) > 0 ? Number(s) : DEFAULT_CEILING_MAX;
}

// BRO-8949: the paid route's per-night request budget follows its queue. A fixed BD_REQ_BUDGET=25 let ~25 of
// ~750 queued paid fetches run a night (12-07: 727 of 752 PAID_FETCH tries budget_capped), so the historic
// backlog needed ~63 nights to reach the 2 clean tries route exhaustion asks for before a review can close.
const PAID_FETCH_K = 2; // gap-route-exhaustion ROUTES.PAID_FETCH.k (asserted equal in the test)
const PAID_TARGET_NIGHTS = 7; // size the budget so the queue gets its K tries within a week
const DEFAULT_PAID_BUDGET_MAX = 300; // ~$0.45/night at Bright Data's $0.0015/request
const DEFAULT_BD_REQ_BUDGET = 25;
// Skips that only delay the next paid try (a budget-capped night, or the lifecycle cooldown after a clean one).
const PAID_WAITING = new Set(['non_evidence_cooldown', 'cooldown']);

/**
 * Reviews waiting on the paid route: planned PAID_FETCH now, plus those a budget-capped try parked for a night
 * (non_evidence_cooldown) or the lifecycle cooldown between clean tries (cooldown), which a post-run plan hides. Pure.
 */
function paidFetchQueue(candidates) {
  let n = 0;
  for (const c of candidates || []) {
    if (!c) continue;
    if (c.strategy === 'PAID_FETCH') { n++; continue; }
    if (!c.strategy && (c.skipped || []).some((k) => k && k.strategy === 'PAID_FETCH' && PAID_WAITING.has(k.reason))) n++;
  }
  return n;
}

/**
 * BD_REQ_BUDGET for tonight: BD_REQ_BUDGET is the floor (the plist's 25; one shared per-run counter, URL_FIND's BD fetches draw on it too),
 * plus enough for the paid queue to get PAID_FETCH_K tries in PAID_TARGET_NIGHTS, capped at
 * GAP_PAID_BUDGET_MAX (default 300). GAP_PAID_ADAPTIVE=0 keeps the floor. Pure.
 */
function paidFetchBudget({ queue, env = process.env } = {}) {
  const num = (v, d) => (/^\d+$/.test(String(v ?? '').trim()) ? Number(String(v).trim()) : d);
  const floor = num(env.BD_REQ_BUDGET, DEFAULT_BD_REQ_BUDGET);
  const max = Math.max(floor, num(env.GAP_PAID_BUDGET_MAX, DEFAULT_PAID_BUDGET_MAX));
  const q = Math.max(0, Number(queue) || 0);
  if (String(env.GAP_PAID_ADAPTIVE || '').trim() === '0') return { budget: floor, floor, max, queue: q, why: 'GAP_PAID_ADAPTIVE=0' };
  const want = floor + Math.ceil((q * PAID_FETCH_K) / PAID_TARGET_NIGHTS);
  const budget = Math.min(max, want);
  return { budget, floor, max, queue: q, why: budget === max && want > max ? `capped at GAP_PAID_BUDGET_MAX ${max}` : `${q} queued x${PAID_FETCH_K} tries over ${PAID_TARGET_NIGHTS} nights + floor ${floor}` };
}

/**
 * BRO-10359: a night that spends its whole time budget with untried reviews left runs again the same night. From
 * 2026-12-25 an import of older shows added 3,214 reviews in a week while the one 90-minute run recovered 1,170 and
 * stopped on its time budget every night: the list could only grow, whatever the recovery rate. Up to CATCHUP_ROUNDS_MAX
 * further rounds (also after a night the recovered-review ceiling stopped), free routes only (no search, no paid fetch: those budgets are per night), each started before
 * CATCHUP_START_LATEST local so the Mac is free again by the morning. The gap before each round leaves the run lock open
 * for two ticks of the 20-min opening-window job. GAP_NIGHTLY_CATCHUP=0 switches it off. Pure.
 */
const CATCHUP_ROUNDS_MAX = 3;
const CATCHUP_MIN_UNTRIED = 200; // below this the next night clears it anyway
const CATCHUP_GAP_MIN = 25;
// Short, because the 20-min opening-window job skips its tick while a round holds the lock; shorter still while a show
// opened today or yesterday, when its subscriber reviews are what readers are waiting for.
const CATCHUP_BUDGET_MIN = 45;
const CATCHUP_BUDGET_OPENING_MIN = 15;
const CATCHUP_START_EARLIEST = 90; // 01:30 local: a daytime manual run never starts one
const CATCHUP_START_LATEST = 6 * 60 + 10;
function catchUpDecision({ row, round = 0, localMinute, env = {} }) {
  const no = (why) => ({ run: false, why });
  if (String(env.GAP_NIGHTLY_CATCHUP || '').trim() === '0') return no('GAP_NIGHTLY_CATCHUP=0');
  const r = row || {};
  if (r.status !== 'ran') return no(`the run ended ${r.status || 'without a row'}`);
  if (r.killSwitchStop || r.pushFailed) return no(r.pushFailed ? 'its push failed' : 'the kill switch stopped it');
  if (round >= CATCHUP_ROUNDS_MAX) return no(`${CATCHUP_ROUNDS_MAX} extra rounds already ran`);
  if (!r.timeBudgetHit && !r.ceilingHit) return no('it finished its plan');
  if (!Number.isFinite(r.openLive) || !Number.isFinite(r.openWaiting)) return no('no count of what is left');
  const untried = r.openLive - r.openWaiting;
  if (untried < CATCHUP_MIN_UNTRIED) return no(`${untried} left to try, under ${CATCHUP_MIN_UNTRIED}`);
  const start = localMinute + CATCHUP_GAP_MIN;
  if (!(localMinute >= CATCHUP_START_EARLIEST && start <= CATCHUP_START_LATEST)) return no('outside the night hours');
  return { run: true, why: `${untried} still to try`, gapMin: CATCHUP_GAP_MIN };
}
/**
 * Env of a catch-up round, marked so the round knows its number and never reads as the scheduled run. Free routes only:
 * no paid fetch, no link search. The request budgets are 1, not 0: two of them read 0 as "no cap" (brightdata-caps, serp-query-cap).
 */
function catchUpEnv(env, round, { night = '', justOpened = false } = {}) {
  return {
    ...env, GAP_NIGHTLY_TRIGGER: 'catchup', GAP_NIGHTLY_ROUND: String(round), GAP_NIGHTLY_NIGHT: night, WAYBACK_LANE_MIN: '5',
    TIME_BUDGET_MIN: String(justOpened ? CATCHUP_BUDGET_OPENING_MIN : CATCHUP_BUDGET_MIN), SB_CREDIT_BUDGET: '1',
    GAP_RECOVERY_DISABLE_PAID: '1', GAP_PAID_ADAPTIVE: '0', BD_REQ_BUDGET: '1', SERP_QUERY_BUDGET: '1',
    GAP_URL_FIND_ADAPTIVE: '0', GAP_URL_FIND_SERP_MAX: '0', GAP_URL_FIND_MAX_PER_RUN: '0', GAP_URL_FIND_FREE_MAX_PER_RUN: '0',
  };
}
/** Env of the plan that ends a run: every route a normal night has. A catch-up round's paid-off switch would plan the paid queue as empty and count its reviews as waiting. */
const planEnv = (env) => ({ ...env, GAP_RECOVERY_DISABLE_PAID: '' });
/** Run start from a runId like "nightly-2026-12-03T0630-92923" (UTC), else NaN. */
function runStartMs(runId) {
  const m = /^nightly-(\d{4}-\d{2}-\d{2})T(\d{2})(\d{2})-/.exec(String(runId || ''));
  return m ? Date.parse(`${m[1]}T${m[2]}:${m[3]}:00Z`) : NaN;
}

/**
 * Most accepted reviews TIME_BUDGET_MIN allows: the fastest observed accepts/minute over the
 * recent run rows (accepted / (row ts - run start)), times TIME_CAP_HEADROOM, times the budget.
 * Infinity when no row gives a usable rate (no evidence = no time cap). Pure.
 */
function ceilingTimeCap(runRows, timeBudgetMin) {
  const budget = Number(timeBudgetMin);
  if (!(budget > 0)) return Infinity;
  let best = 0;
  for (const r of runRows || []) {
    const mins = (Date.parse(r.ts) - runStartMs(r.runId)) / 60000;
    const acc = Number(r.ownAccepted ?? r.accepted); // its ts and start time the first run, not the rounds
    if (Number.isFinite(mins) && mins >= 1 && acc > 0) best = Math.max(best, acc / mins);
  }
  return best > 0 ? Math.floor(best * TIME_CAP_HEADROOM * budget) : Infinity;
}

/**
 * BRO-8735: tonight's effective ceiling. When the ceiling was hit on CEILING_AUTO_HITS of the
 * last CEILING_AUTO_WINDOW run nights (status ran/failed; busy/disabled/dry are not runs), at
 * the CURRENT level, raise it x1.5, up to `max` and what `timeBudgetMin` allows. The raise is
 * sticky in `state` ({base, effective}) until the owner changes the configured base (a changed
 * base resets it, so a deliberate lower setting is respected). Pure.
 * @returns {{effective:number, state:{base:number,effective:number}, ceilingAuto:{from,to,why}|null, atMax:boolean, hits:number}}
 */
function decideCeilingAuto({ base, state = null, prevRows = [], max = DEFAULT_CEILING_MAX, timeBudgetMin = null }) {
  const b = Number(base);
  // 0 (or junk) is an explicit operator setting, never auto-raised.
  if (!Number.isFinite(b) || b <= 0) return { effective: Number.isFinite(b) ? b : DEFAULT_NIGHTLY_CEILING, state: null, ceilingAuto: null, atMax: false, limitWhy: null, hits: 0 };
  const runs = (prevRows || []).filter((r) => r.status === 'ran' || r.status === 'failed');
  const timeCap = ceilingTimeCap(runs.slice(-14), timeBudgetMin);
  const limit = Math.max(b, Math.min(max, timeCap)); // never below the configured base
  const limitWhy = Math.min(max, timeCap) === max ? `hard max ${max}` : `time budget limit ${timeCap}`;
  const carried = state && Number(state.base) === b && Number(state.effective) > b ? Number(state.effective) : b;
  const current = Math.min(carried, limit);
  // One night = one UTC date (a manual re-run the same date is the same night); hit if any run hit
  // AT the current level: hits at another level (before a raise, or before the owner changed the
  // base) say nothing about this one.
  const nights = new Map();
  for (const r of runs) {
    const d = String(r.ts || '').slice(0, 10);
    nights.set(d, (nights.get(d) || false) || (!!r.ceilingHit && Number(r.ceiling) === current));
  }
  const recent = [...nights.values()].slice(-CEILING_AUTO_WINDOW);
  const hits = recent.filter(Boolean).length;
  const out = { effective: current, state: { base: b, effective: current }, ceilingAuto: null, atMax: false, limitWhy, hits };
  if (hits < CEILING_AUTO_HITS) return out;
  const want = Math.ceil(current * CEILING_AUTO_FACTOR);
  const to = Math.min(want, limit);
  if (to > current) {
    out.effective = to;
    out.state = { base: b, effective: to };
    out.ceilingAuto = { from: current, to, why: `ceiling hit on ${hits} of the last ${recent.length} run nights${to < want ? ` (${limitWhy})` : ''}` };
    return out;
  }
  out.atMax = true;
  return out;
}

/**
 * Counts from the driver's dry-run plan (candidates of every open gap).
 * needsDecision = gaps on historic shows (>2y) with no automatic strategy
 * left because every try was used up: the batch the owner will be asked to
 * close (revised plan item 7; recent shows are never in it).
 */
function planCounts(candidates, { terminal = null } = {}) {
  let openTotal = 0; let openRecent = 0; let needsDecision = 0; let excludedRecords = 0;
  // BRO-8529: openTotal keeps its meaning (alerts key on it); openActionable leaves out the
  // parked rows (gap-terminal.openDisposition), which are listed by reason, never hidden.
  let openActionable = 0; let openWaiting = 0; let openArchive = 0; const parked = {};
  // BRO-8736: the owner-facing split. openLive = still has a route that is not exhausted
  // (actionable tonight or waiting on a timer); openRecentRecheck = recent show, every route
  // spent, re-checked monthly; openAwaitingOwner = historic show, every route spent (the
  // gap-terminal owner batch material); terminal = already marked text-unrecoverable.
  const ownerDispositions = []; // BRO-9446 R6: the shared owner split (gap-open-disposition.ownerSplit)
  for (const c of candidates || []) {
    const d = require('./gap-open-disposition').openDisposition(c);
    if (d.parked) parked[d.disposition] = (parked[d.disposition] || 0) + 1;
    else { openActionable++; if (d.disposition === 'waiting') openWaiting++; if (c.strategy === 'ARCHIVE' || (!c.strategy && (c.skipped || []).some((k) => k.strategy === 'ARCHIVE' && k.reason === 'archive_blocked'))) openArchive++; } // BRO-9198: or held by the block with no other route tonight
    // BRO-7942: a wrongShow/wrongProduction record is not a recoverable gap (the gate refuses it
    // before looking at text); 483 of them inflated openTotal. Reported on their own.
    if ((c.skipped || []).some((k) => k.strategy === 'ANY' && k.reason === 'excluded_record')) { excludedRecords++; continue; }
    openTotal++;
    ownerDispositions.push(d.disposition);
    if (c.recency === 'recent') openRecent++;
  }
  const split = require('./gap-open-disposition').ownerSplit(ownerDispositions);
  needsDecision = split.awaitingOwner;
  return { openTotal, openRecent, needsDecision, excludedRecords, openActionable, openWaiting, openArchive, parked, openLive: split.beingWorked, openRecentRecheck: split.recheckRecent, openAwaitingOwner: split.awaitingOwner, openParkedLowImpact: split.parkedLowImpact, terminal: Number.isFinite(terminal) ? terminal : null };
}

/** Reviews whose latest ledger row is pending_push and older than PENDING_STUCK_HOURS. */
function pendingStuckCount(ledgerRows, nowMs = Date.now()) {
  return pendingStuckKeys(ledgerRows, nowMs).length;
}

/** BRO-8737: the review files behind pendingStuckCount (sorted), so the alert can name them. */
function pendingStuckKeys(ledgerRows, nowMs = Date.now()) {
  const latest = new Map();
  for (const r of ledgerRows || []) {
    if (INERT.has(r.strategy)) continue; // read-only probe, never resolves a push
    // Same order as every other reader: a landing in the same ms as its
    // pending_push comes after it, whatever the file order (BRO-10090).
    const prev = latest.get(r.reviewKey);
    if (!prev || compareRows(r, prev.row) >= 0) latest.set(r.reviewKey, { t: Date.parse(r.ts || ''), row: r });
  }
  const out = [];
  for (const [k, v] of latest) {
    if (v.row.outcome === 'pending_push' && Number.isFinite(v.t) && nowMs - v.t > PENDING_STUCK_HOURS * 3600e3) out.push(String(k));
  }
  return out.sort();
}

/** Last row that actually ran the live driver (not dry-run/disabled/busy). */
function lastRanRow(rows) {
  for (let i = (rows || []).length - 1; i >= 0; i--) if (rows[i].status === 'ran') return rows[i];
  return null;
}

/** Last row whose driver run produced a summary (ran or failed): the auth-streak base. */
function lastSummaryRow(rows) {
  for (let i = (rows || []).length - 1; i >= 0; i--) if (rows[i].status === 'ran' || rows[i].status === 'failed') return rows[i];
  return null;
}

/**
 * auth_failed streak in nights. A night with no browser attempt at all (screen
 * locked, no GUI) says nothing about the login: the streak carries over.
 * @param {{authFailed:boolean, authOk:boolean}} tonight
 */
function nextAuthStreak(prevRow, tonight) {
  const prev = (prevRow && Number(prevRow.authFailedStreak)) || 0;
  if (tonight.authFailed) return prev + 1;
  if (tonight.authOk) return 0;
  return prev;
}

/**
 * Per-site streaks: site A failing one night and site B the next is not "B
 * failed 2 nights". A site not tried tonight carries its streak.
 * @returns {Record<string, number>} only sites with a streak > 0
 */
function nextAuthStreaks(prevRow, failedOutlets = [], okOutlets = []) {
  const prev = (prevRow && prevRow.authFailedStreaks && typeof prevRow.authFailedStreaks === 'object') ? prevRow.authFailedStreaks : {};
  const out = {};
  for (const [k, v] of Object.entries(prev)) if (Number(v) > 0) out[k] = Number(v);
  for (const o of okOutlets) delete out[o];
  for (const o of failedOutlets) out[o] = (prev[o] ? Number(prev[o]) : 0) + 1;
  return out;
}

/**
 * BRO-7944: a strategy that attempted work on each of the last N ran nights (tonight
 * included) and got 0 accepted on every one. A strategy not attempted tonight does
 * not extend or break the streak: only nights it was attempted count.
 * @param {Array} prevRows earlier nightly rows (status 'ran')
 * @param {object} byStrategy tonight's summary.byStrategy ({S: {attempted, accepted}})
 * @returns {string[]} strategy names, sorted
 */
function zeroYieldStrategies(prevRows, byStrategy, nights = ZERO_YIELD_NIGHTS) {
  const ran = (prevRows || []).filter((r) => r.status === 'ran');
  const out = [];
  for (const [name, b] of Object.entries(byStrategy || {})) {
    if (!b || !(b.attempted > 0) || b.accepted > 0) continue;
    if (INERT.has(name)) continue;
    let streak = 1;
    for (let i = ran.length - 1; i >= 0 && streak < nights; i--) {
      const p = (ran[i].byStrategy || {})[name];
      if (!p || !(p.attempted > 0)) continue; // not attempted that night: neutral
      if (p.accepted > 0) break;
      streak++;
    }
    if (streak >= nights) out.push(name);
  }
  return out.sort();
}

/**
 * BRO-7944 missed-run alarm: no nightly row (dry runs do not count) in `hours`.
 * Pure. Returns the alert, or null when a row is fresh or the job has never run.
 */
function missedRunAlert(rows, nowMs = Date.now(), hours = STALE_ROW_HOURS) {
  const real = (rows || []).filter((r) => r.status !== 'dry_run');
  if (!real.length) return null;
  const last = real[real.length - 1];
  const ageH = (nowMs - Date.parse(last.ts)) / 3600e3;
  if (Number.isFinite(ageH) && ageH <= hours) return null;
  const ran = lastRanRow(real);
  return { key: 'missed_run', text: `no nightly recovery run was recorded in the last ${hours} hours${ran ? ` (last ran ${new Date(ran.ts).toISOString().slice(0, 10)})` : ''}; check the Mac's scheduled job` };
}

/**
 * BRO-8690: the link search (URL_FIND) planned many reviews tonight but tried
 * only a few (12-05: 1 of 230, no alert; a pool that silently stopped pooling
 * left one ~25-min search eating the whole slice). Not raised when the run
 * stopped early on its ceiling, time budget or the kill switch (an error stop
 * such as a lost parent keeps it: nothing else on the row says so).
 * Pure.
 */
const URL_FIND_STARVED_MIN_PLANNED = 20;
const URL_FIND_STARVED_SHARE = 0.25;
function urlFindStarvedAlert({ planned, attempted, ceilingHit = false, timeBudgetHit = false, stoppedEarly = false }) {
  if (!Number.isFinite(planned) || planned < URL_FIND_STARVED_MIN_PLANNED || ceilingHit || timeBudgetHit || stoppedEarly) return null;
  const n = Number(attempted) || 0;
  if (n >= planned * URL_FIND_STARVED_SHARE) return null;
  return { key: 'url_find_starved', text: `the link search tried only ${n} of the ${planned} reviews it planned tonight, so the rest wait another night` };
}

/**
 * ACTION alerts only (no per-outlet noise): lost browser session for 2+
 * nights, a pending push stuck past a day or failed tonight, reconcile
 * reopening recovered reviews, the nightly ceiling hit, the run failing.
 * @returns {Array<{key:string, text:string}>} plain-English, owner-readable
 */
/**
 * BRO-9283: outlets the cookie-renew job (renew-cookies.js, data/cookies/_renew-state.json) saw logged in within
 * RENEW_OK_MAX_AGE_H and holds no needs-human stop for. Its in-profile probe is the login authority: when it says
 * logged in and the nightly's browser probe says auth_failed, the nightly probe is wrong (Dec 10-13: The Times
 * "Verifying Device" interstitial), and asking the owner to log in would be a false alarm. Pure.
 * @param {object|null} renewState parsed _renew-state.json ({ <outlet>: { lastSuccessAt, needsHuman } })
 * @returns {string[]}
 */
const RENEW_OK_MAX_AGE_H = 36;
function renewOkOutlets(renewState, nowMs = Date.now()) {
  if (!renewState || typeof renewState !== 'object') return [];
  return Object.keys(renewState).filter((k) => {
    const v = renewState[k];
    const at = v && Date.parse(v.lastSuccessAt);
    return v && !v.needsHuman && Number.isFinite(at) && nowMs - at <= RENEW_OK_MAX_AGE_H * 3600e3 && nowMs - at >= -3600e3;
  }).sort();
}

function decideAlerts({ urlFindStarved = null, authFailedStreak = 0, authOutlets = [], renewOk = [], pendingStuck = 0, pushFailed = false, reopened = 0, ceilingHit = false, ceiling = DEFAULT_NIGHTLY_CEILING, ceilingAuto = null, ceilingAtMax = false, runFailed = false, runError = '', timeBudgetHit = false, zeroStrategies = [], methodErrorRates = [], archiveBlocked = false }) {
  const out = [];
  if (authFailedStreak >= AUTH_STREAK_ALERT) {
    // BRO-9283: an outlet the login keeper saw logged in is our probe failing, not a lost login (agent work).
    const disagree = authOutlets.filter((o) => renewOk.includes(o));
    const lost = authOutlets.filter((o) => !renewOk.includes(o));
    if (lost.length || !authOutlets.length) {
      const who = lost.length ? lost.join(', ') : 'a subscriber site';
      out.push({ key: 'browser_session_lost', text: `the Mac's ${who} login has failed ${authFailedStreak} nights in a row, so those reviews are not being recovered until it is logged in again` });
    }
    if (disagree.length) {
      out.push({ key: 'browser_probe_disagrees', text: `the review recovery could not read ${disagree.join(', ')} ${authFailedStreak} nights in a row although the cookie keeper says the login works, so the recovery's own check is broken (agent fix, no login needed)` });
    }
  }
  if (pushFailed || pendingStuck > 0) {
    out.push({ key: 'pending_push_stuck', text: pushFailed
      ? 'recovered texts could not be uploaded tonight; they are saved and the next run retries them first'
      : `${pendingStuck} recovered text${pendingStuck === 1 ? ' has' : 's have'} waited more than a day to upload` });
  }
  if (reopened > 0) out.push({ key: 'reconcile_reopened', text: `${reopened} review${reopened === 1 ? '' : 's'} marked recovered had lost the recovered text and ${reopened === 1 ? 'was' : 'were'} reopened` });
  // BRO-8735: binding at the max is the only ceiling state that needs a person (ACTION alert);
  // an automatic raise needs nothing, so it is recorded on the row (ceilingAuto), not alerted.
  if (ceilingAtMax) out.push({ key: 'ceiling_at_max', text: `the nightly limit of ${ceiling} recovered reviews keeps being reached and cannot rise on its own any more (${typeof ceilingAtMax === 'string' ? ceilingAtMax : 'at its limit'}); raise GAP_RECOVERY_NIGHTLY_CEILING_MAX or TIME_BUDGET_MIN in the Mac's nightly job` });
  else if (ceilingHit && !ceilingAuto) out.push({ key: 'ceiling_hit', text: `the nightly limit of ${ceiling} recovered reviews was reached, so more are waiting for the next night` });
  if (timeBudgetHit) out.push({ key: 'time_budget_hit', text: 'the nightly run stopped because it used up its time budget before finishing the plan' });
  if (zeroStrategies.length) out.push({ key: 'strategy_zero_yield', text: `${zeroStrategies.join(', ')} recovered nothing for ${ZERO_YIELD_NIGHTS} nights in a row while being tried` });
  if (methodErrorRates.length) {
    const who = methodErrorRates.map((b) => `${b.method}${b.failureLabel ? ` [${b.failureLabel}]` : ''} (${b.errored} of ${b.runs} lookups failed${b.partial ? `, ${b.partial} more partly answered` : ''}${b.lastError ? `: ${String(b.lastError).slice(0, 60)}` : ''})`).join('; ');
    out.push({ key: 'url_find_method_failing', text: `a link-finding route is failing most of the time, so those reviews are not being searched: ${who}` });
  }
  if (archiveBlocked) out.push({ key: 'archive_blocked', text: 'the Internet Archive is blocking this Mac from reading saved pages (it suspects a bot), so reviews that need a saved copy are not being recovered until the archive lifts the block' });
  if (urlFindStarved) out.push(urlFindStarved);
  if (runFailed) out.push({ key: 'run_failed', text: `the nightly run stopped with an error${runError ? ` (${String(runError).slice(0, 80)})` : ''}` });
  return out;
}

/**
 * Build tonight's row from the pieces the nightly entrypoint gathered.
 * @param {object} a
 * @param {object|null} a.summary driver --summary output ({attempted, accepted, landed, byStrategy, ceilingHit, pushFailed, authFailedOutlets, authOkOutlets, error})
 * @param {object} a.counts planCounts()
 * @param {number} a.reopened reconcile reopen count
 * @param {number} a.superseded of those, recoveries another writer replaced (no alert)
 * @param {number} a.removed of those, recovered files removed on purpose (dedupe, wrong production) (no alert, BRO-8841)
 * @param {Array} a.ledgerRows all ledger rows after the run
 * @param {Array} a.prevRows earlier nightly rows
 */
function buildNightlyRow({ renewState = null, runId, status, summary, counts, reopened = 0, superseded = 0, removed = 0, ledgerRows = [], prevRows = [], ceiling, ceilingAuto = null, ceilingAtMax = false, nowMs = Date.now(), driverExit = 0, ownerBatch = null, trigger = null, busyHolder = null, plistDrift = null }) {
  const s = summary || {};
  // Streaks carry across busy/disabled/dry nights and count failed nights too.
  const base = summary ? lastSummaryRow(prevRows) : null;
  const authFailedStreaks = summary
    ? nextAuthStreaks(base, s.authFailedOutlets || [], s.authOkOutlets || [])
    : { ...((lastSummaryRow(prevRows) || {}).authFailedStreaks || {}) };
  const authFailedStreak = Object.values(authFailedStreaks).reduce((m, v) => Math.max(m, v), 0);
  const authFailedOutlets = Object.keys(authFailedStreaks).filter((k) => authFailedStreaks[k] >= AUTH_STREAK_ALERT).sort();
  const stuckKeys = pendingStuckKeys(ledgerRows, nowMs);
  const pendingStuck = stuckKeys.length;
  // A push failure has its own alert; it is not also a "run failed".
  const runFailed = (status === 'failed' || driverExit !== 0) && !s.pushFailed;
  const row = {
    ts: new Date(nowMs).toISOString(),
    runId,
    status,
    // BRO-8737: 'scheduled' (launchd at the calendar time) | 'manual'; stall/progress rules read scheduled rows only.
    trigger: trigger === 'scheduled' || trigger === 'manual' ? trigger : null,
    openTotal: counts ? counts.openTotal : null,
    openRecent: counts ? counts.openRecent : null,
    needsDecision: counts ? counts.needsDecision : null,
    // BRO-8736: openLive is the owner-facing number (gaps that still have a route to try).
    openLive: counts && Number.isFinite(counts.openLive) ? counts.openLive : null,
    openRecentRecheck: counts && Number.isFinite(counts.openRecentRecheck) ? counts.openRecentRecheck : null,
    openAwaitingOwner: counts && Number.isFinite(counts.openAwaitingOwner) ? counts.openAwaitingOwner : null,
    // BRO-9446 R6: parked because full text could not change the show's score (renderDigestLine reads it).
    openParkedLowImpact: counts && Number.isFinite(counts.openParkedLowImpact) ? counts.openParkedLowImpact : null,
    terminal: counts && Number.isFinite(counts.terminal) ? counts.terminal : null,
    attempted: s.attempted || 0,
    accepted: s.accepted || 0,
    // BRO-7942: recovered = landed AND the tier went up; landed-without-gain is reported apart.
    recovered: Number.isFinite(s.landedImproved) ? s.landedImproved : (s.landed || 0),
    landedNoTierGain: Number.isFinite(s.landedImproved) ? Math.max(0, (s.landed || 0) - s.landedImproved) : null,
    excludedRecords: counts ? counts.excludedRecords : null,
    openActionable: counts && Number.isFinite(counts.openActionable) ? counts.openActionable : null,
    parked: counts && counts.parked ? counts.parked : null,
    openWaiting: counts && Number.isFinite(counts.openWaiting) ? counts.openWaiting : null,
    openArchive: counts && Number.isFinite(counts.openArchive) ? counts.openArchive : null, // next try is a saved copy (BRO-10359)
    archiveBlockMoved: archiveBlockMoved(s), // BRO-9198
    slots: s.slots || null,
    urlFindSpentMin: Number.isFinite(s.urlFindSpentMin) ? s.urlFindSpentMin : null,
    // BRO-8690: URL_FIND items the run planned, and how many waited because the slice ran out.
    urlFindPlanned: Number.isFinite(s.urlFindPlanned) ? s.urlFindPlanned : null,
    urlFindSliceSkipped: Number.isFinite(s.urlFindSliceSkipped) ? s.urlFindSliceSkipped : null,
    byStrategy: s.byStrategy || {},
    reopened,
    // Of reopened: another writer re-fetched the same url and its newer text
    // stands (gap-recovery-ledger SUPERSEDED_REASON). Not a loss, no alert.
    superseded,
    // BRO-8841: of reopened: the recovered file was removed on purpose (no alert).
    removed,
    pendingStuck,
    pendingStuckFiles: stuckKeys.slice(0, 20),
    authFailedStreak,
    authFailedStreaks,
    authFailedOutlets,
    ceiling,
    ceilingHit: !!s.ceilingHit,
    // BRO-8735: the automatic raise applied tonight ({from, to, why}), and whether it is stuck at its max.
    ceilingAuto: ceilingAuto || null,
    ceilingAtMax: !!(ceilingAtMax && s.ceilingHit),
    timeBudgetHit: !!s.timeBudgetHit,
    pushFailed: !!s.pushFailed,
    // BRO-8737: why the browser route could not start tonight (gui-session reason), null when it could.
    browserGate: s.browserGate ? String(s.browserGate).slice(0, 120) : null,
    // Stage 4: an unanswered owner batch (gap-terminal.js --owner-batch): count + file name only.
    ownerBatchPending: ownerBatch && Number.isFinite(Number(ownerBatch.count))
      ? { count: Number(ownerBatch.count), date: ownerBatch.date || null, file: ownerBatch.file ? path.basename(String(ownerBatch.file)) : null }
      : null,
  };
  if (busyHolder) row.busyHolder = busyHolder;
  if (plistDrift && plistDrift.length) row.plistDrift = plistDrift;
  if (status === 'ran' && s.killSwitchStop) row.killSwitchStop = true; // BRO-9488: the digest must not call a stopped run uncapped
  if (row.trigger === null) delete row.trigger; // legacy callers: rowTrigger infers it from the runId
  row.zeroYieldStrategies = status === 'ran' ? zeroYieldStrategies(prevRows, row.byStrategy) : [];
  row.urlFindMethodErrors = status === 'ran' ? require('./url-find-method-health').urlFindMethodErrorRates(ledgerRows, { nowMs }) : [];
  row.alerts = status === 'dry_run' || status === 'disabled' ? [] : decideAlerts({
    urlFindStarved: status === 'ran' ? urlFindStarvedAlert({ planned: row.urlFindPlanned, attempted: ((row.byStrategy || {}).URL_FIND || {}).attempted, ceilingHit: row.ceilingHit, timeBudgetHit: row.timeBudgetHit, stoppedEarly: !!s.killSwitchStop }) : null,
    timeBudgetHit: row.timeBudgetHit, zeroStrategies: archiveWasBlocked(row) ? row.zeroYieldStrategies.filter((s) => s !== 'ARCHIVE') : row.zeroYieldStrategies, // the block line already says why
    archiveBlocked: archiveWasBlocked(row),
    authFailedStreak, authOutlets: authFailedOutlets, renewOk: renewOkOutlets(renewState, nowMs), pendingStuck, pushFailed: row.pushFailed,
    methodErrorRates: row.urlFindMethodErrors, reopened: Math.max(0, reopened - superseded - removed), ceilingHit: row.ceilingHit, ceiling, ceilingAuto, ceilingAtMax: ceilingAtMax && row.ceilingHit ? ceilingAtMax : false, runFailed, runError: s.error,
  });
  // BRO-8627: 2 nights of nothing recovered (busy/failed/zero) or a stale ledger. Judged on the
  // history including tonight's row; skipped for dry runs and the kill switch (alerts stay []).
  if (status !== 'dry_run' && status !== 'disabled') {
    const H = require('./gap-nightly-health');
    const hist = [...(prevRows || []), row];
    // BRO-8737 health rules (ACTION alerts; see gap-nightly-health.js header).
    const busy = H.busyStreakAlert(hist);
    const extra = [
      busy,
      H.progressAlert(hist, nowMs),
      // pendingStuck is judged after the run, whose first step retried every pending push.
      pendingStuck > 0 && status !== 'busy' ? H.pendingStuckFilesAlert(stuckKeys) : null,
      H.plistDriftAlert(plistDrift),
      H.browserLoginAlert(hist),
    ].filter(Boolean);
    // The file list replaces the count-only stuck line (one sentence per problem); a push failure keeps its own line.
    if (extra.some((a) => a.key === 'pending_push_stuck_files') && !row.pushFailed) row.alerts = row.alerts.filter((a) => a.key !== 'pending_push_stuck');
    for (const a of extra) row.alerts.push({ key: a.key, text: a.text });
    // A busy-streak alert already says why nothing was recovered and names the holder.
    const st = busy ? null : require('./gap-nightly-stall').stallAlert(hist, nowMs);
    if (st) row.alerts.push(st);
  }
  return row;
}

const fmt = (n) => Number(n).toLocaleString('en-US');

/**
 * The ONE aggregated owner line for the morning digest, or null when the job
 * has never run. Plain English, no ids.
 * @param {Array} rows readNightlyRows()
 * @returns {string|null}
 */
/** BRO-9283: alert keys only the owner's hands can clear; they belong in the owner's part of the digest. */
const OWNER_ALERT_KEYS = Object.freeze(['browser_session_lost']);
/** One plain sentence for the owner's top block from the latest row's owner-hands alerts, or null. Pure. */
function ownerAlertLine(row, nowMs = Date.now()) {
  // A stale row (the Mac stopped running the nightly) has its own missed-run line; never repeat an old ask.
  const ageH = row && (nowMs - Date.parse(row.ts)) / 3600e3;
  if (!Number.isFinite(ageH) || ageH > STALE_ROW_HOURS) return null;
  const texts = ((row && row.alerts) || []).filter((a) => a && OWNER_ALERT_KEYS.includes(a.key) && a.text).map((a) => a.text);
  if (!texts.length) return null;
  const t = texts.join('; ');
  return `Needs you: ${t.charAt(0).toUpperCase()}${t.slice(1)}.`;
}

/**
 * BRO-9488: say how much of the open backlog is only waiting, and when the run positively shows it
 * was not capacity-bound, say capacity is not the brake. The owner learned the real brake (retry
 * spacing) only by asking: the 2026-12-16 run tried all 349 actionable rows while 2,698 open gaps
 * waited. "Waiting" also covers cooldowns and blocked routes (gap-open-disposition), so the count is
 * worded neutrally; no next-try date (the driver keeps only the skip reason). Pure.
 * @returns {string|null}
 */
function throttleClause(row) {
  const r = row || {};
  if (r.status !== 'ran') return null;
  if (!Number.isFinite(r.openWaiting) || r.openWaiting <= 0 || !Number.isFinite(r.openTotal) || r.openTotal <= 0 || r.openWaiting > r.openTotal) return null;
  const base = `${fmt(r.openWaiting)} of the ${fmt(r.openTotal)} still open are waiting for a later try (a gap between retries, a cooldown or a blocked route), not something tried last night`;
  return noCapacityLimitEvidence(r) ? `${base}; last night hit no nightly limit, so those waits, not capacity, hold the backlog back` : base;
}

/** True only on affirmative evidence that nothing capped the run (ship-check: absent fields never count). Pure. */
function noCapacityLimitEvidence(r) {
  if (r.ceilingHit !== false || r.timeBudgetHit !== false || r.urlFindSliceSkipped !== 0) return false;
  if (r.killSwitchStop || r.browserGate || r.pushFailed) return false;
  if ((r.alerts || []).some((a) => a && a.key === 'url_find_starved')) return false;
  // a spent paid/request budget turns tries into cooldowns ("waiting"), so it is a capacity limit
  for (const b of Object.values(r.byStrategy || {})) {
    if (Object.keys((b && b.outcomes) || {}).some((k) => /budget_capped/.test(k))) return false;
  }
  return true;
}

function renderDigestLine(rows, nowMs = Date.now()) {
  const real = (rows || []).filter((r) => r.status !== 'dry_run');
  if (!real.length) return null;
  const last = real[real.length - 1];
  const ageH = (nowMs - Date.parse(last.ts)) / 3600e3;
  if (!Number.isFinite(ageH) || ageH > STALE_ROW_HOURS) {
    const ran = lastRanRow(real);
    return `Review texts: the nightly recovery did not run last night${ran ? ` (last ran ${new Date(ran.ts).toISOString().slice(0, 10)})` : ''}. Needs attention: ${missedRunAlert(real, nowMs).text}.`;
  }
  if (last.status === 'disabled') return 'Review texts: the nightly recovery is switched off.';
  if (last.status === 'busy') {
    // BRO-8627: a busy night carries the stall alert (the Nov incident was busy nights); show it.
    const ba = (last.alerts || []).map((a) => a.text).filter(Boolean);
    return `Review texts: the nightly recovery was skipped last night because a manual recovery was running.${ba.length ? ` Needs attention: ${ba.join('; ')}.` : ''}`;
  }
  const bits = [];
  if (Number.isFinite(last.openRecent)) {
    const prev = lastRanRow(real.slice(0, -1));
    let change = '';
    if (prev && Number.isFinite(prev.openRecent)) {
      const d = last.openRecent - prev.openRecent;
      change = d < 0 ? ` (${fmt(-d)} fewer than the night before)` : d > 0 ? ` (${fmt(d)} more than the night before)` : ' (no change)';
    }
    bits.push(`${fmt(last.openRecent)} reviews of recent shows still lack their full text${change}`);
  }
  bits.push(`${fmt(last.recovered || 0)} recovered last night`);
  const ob = last.ownerBatchPending;
  if (ob && ob.count > 0) {
    bits.push(`${fmt(ob.count)} older ones are waiting for your yes or no${ob.file ? ` (${ob.file} in your claude-outputs folder)` : ''}`);
  } else if (Number.isFinite(last.needsDecision)) {
    bits.push(`${fmt(last.needsDecision)} older ones ${last.needsDecision === 1 ? 'has' : 'have'} run out of automatic options and are no longer retried (closed nightly once the evidence rule is met)`);
  }
  // BRO-9446 R6: owner A (2026-12-16) parks older closed-show gaps whose full text cannot change the score.
  if (Number.isFinite(last.openParkedLowImpact) && last.openParkedLowImpact > 0) bits.push(`${fmt(last.openParkedLowImpact)} older ${last.openParkedLowImpact === 1 ? 'one is' : 'ones are'} parked because ${last.openParkedLowImpact === 1 ? 'its' : 'their'} full text could not change the show's score`);
  const tc = throttleClause(last);
  if (tc) bits.push(tc);
  let line = `Review texts: ${bits.join('; ')}.`;
  if (last.status === 'failed' && !(last.alerts || []).some((a) => a.key === 'run_failed')) line += ' The nightly run stopped with an error.';
  const alerts = (last.alerts || []).map((a) => a.text).filter(Boolean);
  if (alerts.length) line += ` Needs attention: ${alerts.join('; ')}.`;
  if (last.ceilingAuto && last.ceilingAuto.to) line += ` The nightly limit rose on its own from ${fmt(last.ceilingAuto.from)} to ${fmt(last.ceilingAuto.to)} because it kept being reached.`;
  const fl = outletFloorLine(last.outletFloors);
  if (fl) line += ` ${fl}`;
  return line;
}

/** The counts-only slice of check-outlet-fulltext-floors.js --json kept on the nightly row (BRO-7702). Pure. */
function outletFloorSummary(v) {
  if (!v || typeof v !== 'object' || !Array.isArray(v.outlets)) return null;
  return {
    ok: !!v.ok,
    below: v.outlets.filter((x) => x.below).map((x) => ({ outlet: x.outlet, pct: x.pct, floor: x.floor, unattempted: x.unattempted })),
    failingOutlets: v.failingOutlets || [],
    staleUnattempted: (v.staleUnattempted || []).length,
  };
}

/** One plain-English digest sentence for the floor verdict; null when every outlet is at its floor. Pure. */
function outletFloorLine(f) {
  if (!f || (f.ok && !(f.below || []).length)) return null;
  const parts = [];
  if ((f.below || []).length) parts.push(`below the full-text target: ${f.below.map((b) => `${b.outlet} ${b.pct}% (target ${b.floor}%)`).join(', ')}`);
  if (f.staleUnattempted) parts.push(`${fmt(f.staleUnattempted)} major-outlet review${f.staleUnattempted === 1 ? '' : 's'} missing text for over a week with no recovery attempt yet`);
  return `Major outlets ${parts.join('; ')}.`;
}

/**
 * BRO-9244: archive_unavailable reasons look like
 * "archive_unavailable: rate_limited: web.archive.org" or
 * "archive_unavailable: archive_auth_required: Internet Archive ...".
 * Return the subtype as a snake_case key ("rate_limited"), "unknown" for a bare
 * archive_unavailable, or null when the reason is not archive_unavailable.
 */
const MAX_UNAVAILABLE_KEYS = 20;
const ARCHIVE_BUSY_HTTP_RE = /^(cdx_)?http_(429|503)$/;
const isArchiveBusyKey = (k) => k === 'rate_limited' || k === 'archive_blocked' || ARCHIVE_BUSY_HTTP_RE.test(k);

/** Reviews sent to another route tonight because of a block that still stood when the run ended (a run cut short: assumed), else 0. Pure. */
function archiveBlockMoved(s) {
  const p = s && s.archiveReplan;
  return p && s.archiveBlockStands !== false ? (p.moved || 0) + (p.held || 0) : 0;
}

/**
 * BRO-9244: true when the archive answered tonight's ARCHIVE strategy with its bot block, or (BRO-9198) reviews were moved
 * off it for a block that still stands, whatever tonight's few probes ran into. Pure.
 */
function archiveWasBlocked(row) {
  if (row && row.archiveBlockMoved > 0) return true;
  const a = ((row && row.byStrategy) || {}).ARCHIVE;
  return !!(a && a.unavailableReasons && a.unavailableReasons.archive_blocked > 0);
}

function archiveUnavailableSubtype(reason) {
  const parts = String(reason || '').split(':').map((x) => x.trim());
  if (parts[0] !== 'archive_unavailable') return null;
  // Bounded, stable keys for the published row: "CDX HTTP 403" -> "cdx_http_403".
  // diacritic-guard-ok: snake_cases an ASCII error-reason token into a JSON key, never a show title
  const key = String(parts[1] || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);
  return key || 'unknown';
}

/**
 * Count one attempt into the nightly summary's byStrategy (the driver's
 * record() calls this). outcomes keys stay `${outcome}:${reason head}`;
 * BRO-9244 adds unavailableReasons (subtype counts of archive_unavailable),
 * always present on ARCHIVE so a night with zero "busy" is distinguishable
 * from a row written before the field existed.
 */
function bumpStrategyOutcome(byStrategy, strategy, extra = {}) {
  const b = (byStrategy[strategy] = byStrategy[strategy] || { attempted: 0, accepted: 0, outcomes: {} });
  if (strategy === 'ARCHIVE' && !b.unavailableReasons) b.unavailableReasons = {};
  b.attempted++;
  const k = `${extra.outcome}:${String(extra.reason || '').split(':')[0]}`;
  b.outcomes[k] = (b.outcomes[k] || 0) + 1;
  let sub = archiveUnavailableSubtype(extra.reason);
  if (sub) {
    b.unavailableReasons = b.unavailableReasons || {};
    // Free-text errors must not grow the published row without bound.
    // Busy keys are never folded: archiveBusyShare reads them by name.
    const has = (k) => Object.prototype.hasOwnProperty.call(b.unavailableReasons, k);
    if (!has(sub) && !isArchiveBusyKey(sub) && Object.keys(b.unavailableReasons).length >= MAX_UNAVAILABLE_KEYS) sub = 'other';
    b.unavailableReasons[sub] = (has(sub) ? b.unavailableReasons[sub] : 0) + 1;
  }
  return b;
}

/**
 * BRO-9244 goal metric: share of tonight's ARCHIVE attempts that came back
 * "busy" (archive_unavailable: rate_limited, or an archive HTTP 429/503). null when the row predates
 * unavailableReasons or ran no ARCHIVE attempts (not measurable).
 */
function archiveBusyShare(row) {
  const a = ((row && row.byStrategy) || {}).ARCHIVE;
  if (!a || !a.unavailableReasons || !a.attempted) return null;
  // "Busy" = our limiter refused (rate_limited) OR the archive itself said 429/503 or blocked us
  // (CDX HTTP 429 alone is ~450 past attempts). Counting only rate_limited would
  // let raw overload pass the goal.
  const busy = Object.entries(a.unavailableReasons)
    .filter(([k]) => isArchiveBusyKey(k))
    .reduce((n, [, v]) => n + (v || 0), 0);
  return { attempted: a.attempted, busy, share: busy / a.attempted };
}

module.exports = {
  archiveWasBlocked, archiveBlockMoved, archiveUnavailableSubtype, bumpStrategyOutcome, archiveBusyShare,
  paidFetchQueue, paidFetchBudget, PAID_FETCH_K, PAID_TARGET_NIGHTS, DEFAULT_PAID_BUDGET_MAX,
  urlFindStarvedAlert, URL_FIND_STARVED_MIN_PLANNED,
  zeroYieldStrategies,
  missedRunAlert,
  ZERO_YIELD_NIGHTS,
  outletFloorSummary,
  outletFloorLine,
  INERT_STRATEGIES: INERT,
  NIGHTLY_REL,
  DEFAULT_NIGHTLY_CEILING,
  PENDING_STUCK_HOURS,
  AUTH_STREAK_ALERT,
  STALE_ROW_HOURS,
  EXHAUSTED_REASONS,
  nightlyPathDefault,
  readNightlyRows,
  appendNightlyRow,
  nightlyCeiling,
  nightlyCeilingMax,
  ceilingTimeCap,
  catchUpDecision, catchUpEnv, planEnv, foldCatchUps, CATCHUP_ROUNDS_MAX,
  decideCeilingAuto,
  CEILING_AUTO_FACTOR,
  DEFAULT_CEILING_MAX,
  planCounts,
  pendingStuckCount,
  pendingStuckKeys,
  lastRanRow,
  lastSummaryRow,
  nextAuthStreak,
  nextAuthStreaks,
  decideAlerts,
  renewOkOutlets,
  ownerAlertLine,
  OWNER_ALERT_KEYS,
  buildNightlyRow,
  renderDigestLine,
  throttleClause,
};
