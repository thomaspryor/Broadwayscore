#!/usr/bin/env node
/**
 * gap-recovery-nightly.js — the nightly review-text recovery job (BRO-7171
 * Stage 3). Run by launchd (scripts/launchd/com.broadwayscore.gap-recovery-nightly.plist)
 * from the main checkout after sync-audit-checkout.sh has fast-forwarded it.
 *
 * Order, each step a child run of scripts/gap-recovery-driver.js:
 *   0. kill switch (GAP_RECOVERY_DISABLED=1 or ~/.broadwayscore-state/gap-recovery-disabled)
 *      -> a 'disabled' row, nothing else
 *   1. whole-run lock (recovery-run-lock): a manual recover-*-browser.js run
 *      in progress -> a 'busy' row, nothing else
 *   2. seed the machine ledger ~/.broadwayscore-state/gap-recovery/attempts.jsonl
 *      from origin/main + the checkout's working copy
 *   3. driver --reconcile (recovered rows whose text is gone are reopened)
 *   4. driver live: retries pending pushes FIRST, then new work, recent shows
 *      first, under the nightly ceiling and spend caps. With the screen locked
 *      the browser strategy records browser_unavailable (non-evidence) and
 *      the free strategies still run.
 *   4b. recover-pending-subscriber-browser.js (BRO-8580): drains paywalled _pending stubs through
 *      the logged-in browser, under the same lock and time budget; skipped in --dry-run, fail-soft
 *   4c. gap-close-corroborated.js --apply (BRO-8691): closes texts independent copies already matched
 *   4d. gap-terminal --apply-standing: closes groups A, B and C under the owner's standing answers (BRO-8949, BRO-9365; GAP_TERMINAL_STANDING=0 off)
 *   5. driver --dry-run --json: open-gap counts for the digest line
 *   6. one summary row (gap-recovery-nightly.buildNightlyRow) and publish both
 *      ledgers to origin/main by plumbing (gap-recovery-publish), never by
 *      writing the shared checkout.
 *   7. release the whole-run lock, THEN the Wayback prefix lane (BRO-8827, up to 120 min): no
 *      browser, own lane.lock, so the 20-min opening-window job can run beside it (BRO-8215)
 *
 * Usage:
 *   node scripts/gap-recovery-nightly.js            # the real run
 *   node scripts/gap-recovery-nightly.js --dry-run  # reconcile + plan only, writes and publishes nothing
 * Env (all optional; defaults are the conservative first-week values):
 *   GAP_RECOVERY_NIGHTLY_CEILING (60 accepted reviews; the plist sets 200)  BD_REQ_BUDGET (25; the floor: the paid queue raises it up to GAP_PAID_BUDGET_MAX 300, BRO-8949; GAP_PAID_ADAPTIVE=0 off)  SERP_QUERY_BUDGET (60; the plist sets 500)
 *   GAP_NIGHTLY_CATCHUP (0 = no extra rounds the same night, BRO-10359)
 *   GAP_RECOVERY_NIGHTLY_CEILING_MAX (1000; auto-raise hard max, BRO-8735)
 *   TIME_BUDGET_MIN (90)  GAP_RECOVERY_STATE_DIR (~/.broadwayscore-state/gap-recovery)
 *   GAP_RECOVERY_NIGHTLY_DRY_RUN=1 (same as --dry-run), or touch <state dir>/dry-run-once for one kickstarted dry run
 */
'use strict';

require('./lib/cli-help').exitOnHelp(module);

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const L = require('./lib/gap-recovery-ledger');
const N = require('./lib/gap-recovery-nightly');

const ROOT = path.join(__dirname, '..');
const STATE_DIR = process.env.GAP_RECOVERY_STATE_DIR || path.join(os.homedir(), '.broadwayscore-state', 'gap-recovery');
// One-shot dry run for a `launchctl kickstart` test (kickstart cannot pass
// flags): touch <state dir>/dry-run-once; the next run is a dry run and
// removes the file.
const DRY_ONCE = path.join(STATE_DIR, 'dry-run-once');
const DRY = process.argv.includes('--dry-run') || process.env.GAP_RECOVERY_NIGHTLY_DRY_RUN === '1' || (() => {
  try { fs.unlinkSync(DRY_ONCE); return true; } catch { return false; }
})();
const LEDGER_REL = path.join('data', 'audit', 'gap-recovery-attempts.jsonl');
const RUN_START_MS = Date.now();
const RUN_ID = `nightly-${new Date().toISOString().replace(/[:.]/g, '').slice(0, 15)}-${process.pid}`;

// BRO-10359: 0 for the scheduled (or a manual) run, 1.. for a same-night catch-up round.
const ROUND = process.env.GAP_NIGHTLY_TRIGGER === 'catchup' ? Math.max(1, parseInt(process.env.GAP_NIGHTLY_ROUND || '1', 10) || 1) : 0;
const NIGHT = (ROUND && process.env.GAP_NIGHTLY_NIGHT) || RUN_ID; // the run a round belongs to
let finishedRow = null; // the row this run recorded, read by catchUp()

const log = (m) => console.log(`[gap-nightly ${new Date().toISOString()}] ${m}`);

function readJsonSafe(p) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } }

function driver(args, env, timeoutMin) {
  log(`driver ${args.join(' ')}`);
  const r = spawnSync(process.execPath, [path.join(__dirname, 'gap-recovery-driver.js'), ...args], {
    cwd: ROOT, env: { ...process.env, ...env }, stdio: 'inherit', timeout: timeoutMin * 60000, killSignal: 'SIGTERM',
  });
  if (r.error) log(`driver ${args[0] || ''} error: ${r.error.message}`);
  return r.status === null ? 1 : r.status;
}

/** True when the nightly's TIME_BUDGET_MIN is already used up (the pending drain is skipped then). */
/**
 * The nightly's Wayback prefix lane (BRO-8827), its own budget, not leftover time: a driver that uses the whole night
 * must not starve it (ship-check 2026-12-06). BRO-9462: 120 min/night clears the queue in ~11d; exits early when empty.
 * Called only after releaseRunLock() (BRO-8215; guarded by scripts/lib/gap-nightly-lane-unlocked.test.mjs).
 */
function runWaybackLane(env) {
  const laneMin = Math.max(1, Number(process.env.WAYBACK_LANE_MIN || 120));
  log(`wayback prefix lane (nightly): ${laneMin} min`); // start line: the forecast measures each run's real duration (BRO-9462)
  const wl = spawnSync(process.execPath, [path.join(__dirname, 'wayback-prefix-lane.js'), `--budget-min=${laneMin}`], {
    // BRO-9244: the URL_FIND depth cap is for the driver's pool only, never the prefix lane.
    cwd: ROOT, env: require('./lib/archive-rate-limiter').withoutUrlFindQueueCap({ ...process.env, ...env }), encoding: 'utf8', timeout: (laneMin + 3) * 60000, killSignal: 'SIGTERM',
  });
  log(`wayback prefix lane: exit ${wl.status === null ? 'killed' : wl.status}; ${String(wl.stdout || '').trim().split('\n').join(' | ').slice(0, 500)}${wl.status !== 0 ? ` ${wl.error ? `(${wl.error.message}) ` : ''}${String(wl.stderr || '').slice(-300)}` : ''}`);
}

function timeBudgetSpent(startedAt, budgetMin) { return Date.now() - startedAt >= budgetMin * 60000; }

function publish(nightlyPath, ledgerPath) {
  if (DRY) return { pushed: false, dryRun: true };
  const { publishLedgers } = require('./lib/gap-recovery-publish');
  return publishLedgers({
    repoDir: ROOT,
    files: [{ rel: LEDGER_REL, localPath: ledgerPath }, { rel: N.NIGHTLY_REL, localPath: nightlyPath }],
    message: `data: gap-recovery nightly ledger (${RUN_ID}) [skip ci]\n\nBRO-7171 Stage 3 nightly job; counts-only rows, published by plumbing.`,
    log,
  });
}

/** check-outlet-fulltext-floors.js --json against tonight's ledger; null when it cannot run (fail-soft). */
function outletFloorVerdict(ledger) {
  const r = spawnSync(process.execPath, [path.join(__dirname, 'check-outlet-fulltext-floors.js'), '--json', `--ledger=${ledger}`], {
    cwd: ROOT, encoding: 'utf8', timeout: 5 * 60000, maxBuffer: 32 * 1024 * 1024,
  });
  try {
    const v = JSON.parse(r.stdout);
    log(`outlet floors: ${v.ok ? 'ok' : `below ${v.failingOutlets.join(',') || '-'}; ${v.staleUnattempted.length} stale unattempted`}`);
    return N.outletFloorSummary(v);
  } catch {
    log(`outlet floors: check did not run (exit ${r.status}) ${String(r.stderr || '').slice(0, 200)}`);
    return null;
  }
}

const PLIST_REL = path.join('scripts', 'launchd', 'com.broadwayscore.gap-recovery-nightly.plist');

/**
 * BRO-8737: trigger (scheduled vs manual) and plist drift for tonight, from the repo plist.
 * Fail-soft: an unreadable plist means default schedule and no drift verdict.
 */
function runContext() {
  const H = require('./lib/gap-nightly-health');
  let text = '';
  try { text = fs.readFileSync(path.join(ROOT, PLIST_REL), 'utf8'); } catch { /* none */ }
  const trigger = H.decideTrigger({ env: process.env, startMs: RUN_START_MS, schedule: H.plistSchedule(text) });
  // A catch-up round changes its own budgets on purpose, so its env is not evidence of an old plist.
  const plistDrift = text && !ROUND ? H.plistDrift(text, process.env) : [];
  log(`trigger ${trigger}${plistDrift.length ? `; PLIST DRIFT ${plistDrift.map((d) => `${d.key}=${d.got} (repo ${d.want})`).join(', ')}` : ''}`);
  // BRO-9283: the cookie keeper's view of each login, so a broken recovery probe is not reported as a lost login.
  let renewState = null;
  try { renewState = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'cookies', '_renew-state.json'), 'utf8')); } catch { /* none */ }
  return { trigger, plistDrift, renewState };
}

/**
 * BRO-8949: the daily backlog forecast rides on the nightly row, so a backlog that will not finish in 14 days becomes
 * a FAIL row in the daily health check (scripts/health-check.js) without anyone running backlog-forecast.js. Fail-soft.
 */
function addForecast(row) {
  if (row.status === 'dry_run' || row.status === 'disabled' || row.status === 'busy') return; // a skipped night measures nothing
  try { require('./lib/backlog-forecast').applyForecast(row, require('./backlog-forecast').build({ extraRows: [row] })); } catch (e) { log(`backlog forecast skipped: ${String(e.message).slice(0, 120)}`); }
}

function finishRow(row, nightlyPath, ledgerPath) {
  addForecast(row);
  if (ROUND) {
    row.catchup = ROUND;
    row.catchupOf = NIGHT; // readNightlyRows adds the round to its night
    // The lock is held by the opening-window job or a manual recovery: this round is dropped, the night itself was fine.
    if (row.status === 'busy') { log('catch-up round dropped: another recovery run holds the lock'); return 0; }
  }
  finishedRow = row;
  log(`summary row: ${JSON.stringify(row)}`);
  if (DRY) { log('dry run: row not recorded, nothing published'); return 0; }
  N.appendNightlyRow(row, nightlyPath);
  try {
    const p = publish(nightlyPath, ledgerPath);
    log(p.pushed ? `published ${p.commit}` : 'ledgers already on origin/main');
    return 0;
  } catch (e) {
    log(`PUBLISH FAILED: ${e.message} (rows stay in ${STATE_DIR}; the next run publishes them)`);
    return 1;
  }
}

function main() {
  const startedAt = Date.now();
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const nightlyPath = path.join(STATE_DIR, 'nightly.jsonl');
  const ledgerPath = path.join(STATE_DIR, 'attempts.jsonl');
  // BRO-8735: a ceiling binding on 2 of the last 3 run nights raises itself x1.5 (sticky in
  // ceiling-auto.json, reset when the configured base changes), up to GAP_RECOVERY_NIGHTLY_CEILING_MAX
  // and what TIME_BUDGET_MIN allows. Spend caps are untouched. Persisted only when the run goes ahead.
  const ceilingStatePath = path.join(STATE_DIR, 'ceiling-auto.json');
  const decideCeiling = () => N.decideCeilingAuto({
    base: N.nightlyCeiling(), state: readJsonSafe(ceilingStatePath), prevRows: N.readNightlyRows(nightlyPath),
    max: N.nightlyCeilingMax(), timeBudgetMin: parseInt(process.env.TIME_BUDGET_MIN || '90', 10) || 90,
  });
  // Early-exit rows use this read; a run that goes ahead re-decides under the lock after seeding.
  // A round is part of the night: it never raises, lowers or saves the ceiling (its shorter budget would cap it low).
  const roundCeiling = () => { const d = decideCeiling(); return { ...d, effective: Math.max(d.effective, Number((readJsonSafe(ceilingStatePath) || {}).effective) || 0), state: null, ceilingAuto: null, atMax: false }; };
  let ca = ROUND ? roundCeiling() : decideCeiling();
  let ceiling = ca.effective;
  log(`${DRY ? 'DRY RUN' : 'LIVE'} ${RUN_ID}; checkout ${ROOT}; ceiling ${ceiling} (configured ${N.nightlyCeiling()}${ca.ceilingAuto ? `; raised ${ca.ceilingAuto.from}->${ca.ceilingAuto.to}: ${ca.ceilingAuto.why}` : ''}${ca.atMax ? `; binding at its limit (${ca.limitWhy})` : ''})`);
  const { seedStateFile } = require('./lib/gap-recovery-publish');
  // A dry run reads a scratch copy so it never creates or touches the machine ledger.
  const runLedger = DRY ? path.join(os.tmpdir(), `gap-nightly-dry-${process.pid}.jsonl`) : ledgerPath;
  // Early exits (kill switch, busy) read the state rows unseeded: seeding
  // rewrites the file (tmp + rename) and must only happen under the run lock.
  const early = { runId: RUN_ID, prevRows: N.readNightlyRows(nightlyPath), ceiling, ceilingAtMax: ca.atMax && ca.limitWhy, counts: null, ...runContext() };

  const ks = L.killSwitchActive();
  if (ks.active) {
    log(`kill switch active (${ks.why}); nothing run`);
    return finishRow(N.buildNightlyRow({ ...early, status: DRY ? 'dry_run' : 'disabled' }), nightlyPath, ledgerPath);
  }

  const { acquireRunLock, RunLockBusyError } = require('./lib/recovery-run-lock');
  if (!DRY) {
    try { acquireRunLock('gap-recovery-nightly'); } catch (e) {
      if (!(e instanceof RunLockBusyError)) throw e;
      log(e.message);
      return finishRow(N.buildNightlyRow({ ...early, status: 'busy', busyHolder: require('./lib/gap-nightly-health').lockHolderInfo(e.holder) }), nightlyPath, ledgerPath);
    }
    seedStateFile({ repoDir: ROOT, rel: N.NIGHTLY_REL, localPath: nightlyPath });
    ca = ROUND ? roundCeiling() : decideCeiling();
    ceiling = ca.effective;
    log(`ceiling under lock: ${ceiling}${ca.ceilingAuto ? ` (raised ${ca.ceilingAuto.from}->${ca.ceilingAuto.to})` : ''}${ca.atMax ? ` (binding at ${ca.limitWhy})` : ''}`);
    // Raise recorded only for a night that runs: a busy night re-decides the same raise next time.
    if (ca.state) {
      try {
        const tmp = `${ceilingStatePath}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify({ ...ca.state, ts: new Date().toISOString(), why: ca.ceilingAuto ? ca.ceilingAuto.why : null }) + '\n');
        fs.renameSync(tmp, ceilingStatePath);
      } catch (e) { log(`ceiling state not saved: ${e.message}`); }
    }
  }
  const base = { ...early, ceiling, ceilingAuto: ca.ceilingAuto, ceilingAtMax: ca.atMax && ca.limitWhy, prevRows: N.readNightlyRows(nightlyPath).filter((r) => !ROUND || r.runId !== NIGHT) };
  if (DRY && fs.existsSync(ledgerPath)) fs.copyFileSync(ledgerPath, runLedger);
  const n = seedStateFile({ repoDir: ROOT, rel: LEDGER_REL, localPath: runLedger });
  log(`ledger ${runLedger}: ${n} rows after seeding`);

  const env = {
    GAP_RECOVERY_LEDGER_PATH: runLedger,
    GAP_RECOVERY_RUN_LOCK_PARENT: String(process.pid),
    GAP_RECOVERY_RUN_CEILING: String(ceiling),
    BD_REQ_BUDGET: process.env.BD_REQ_BUDGET || '25',
    SERP_QUERY_BUDGET: process.env.SERP_QUERY_BUDGET || '60',
    TIME_BUDGET_MIN: process.env.TIME_BUDGET_MIN || '90',
    // BRO-9097: the driver's SB budget (scraper.js default 250/process, hit on Dec 10) also carries the capped Wayback
    // proxy lanes (exact lookups + ARCHIVE snapshot reads); each lane keeps its own daily cap.
    SB_CREDIT_BUDGET: process.env.SB_CREDIT_BUDGET || '2000',
    // BRO-9244: the nightly's own proxy-lane daily counters, so a detached sweep cannot spend them first.
    ARCHIVE_PROXY_LANE_TAG: process.env.ARCHIVE_PROXY_LANE_TAG || 'nightly',
    // BRO-9244: the URL_FIND pool's Wayback reads hold back while the shared queue is over 60s deep (they kept it 180-290s
    // deep and every ARCHIVE snapshot read, 90s limit, was refused). ARCHIVE_URL_FIND_QUEUE_CAP_MS=0 switches it off.
    ARCHIVE_URL_FIND_QUEUE_CAP_MS: process.env.ARCHIVE_URL_FIND_QUEUE_CAP_MS !== undefined ? process.env.ARCHIVE_URL_FIND_QUEUE_CAP_MS : '60000',
  };
  const budget = parseInt(env.TIME_BUDGET_MIN, 10) || 90;
  const dryFlag = DRY ? ['--dry-run'] : [];
  const recSum = path.join(STATE_DIR, `reconcile-summary${DRY ? '-dry' : ''}.json`);
  const runSum = path.join(STATE_DIR, `run-summary${DRY ? '-dry' : ''}.json`);
  const planPath = path.join(STATE_DIR, `plan${DRY ? '-dry' : ''}.json`);
  // BRO-8529: last night's plan sizes the URL_FIND backlog before it is replaced.
  const prevPlan = readJsonSafe(planPath);
  for (const p of [recSum, runSum, planPath]) { try { fs.unlinkSync(p); } catch { /* none */ } }
  const UF = require('./lib/gap-url-find');
  const urlFindBacklog = prevPlan && Array.isArray(prevPlan.candidates) ? prevPlan.candidates.filter((c) => c.strategy === 'URL_FIND').length : null;
  const serpYield = UF.urlFindSerpYield(L.readRows(runLedger));
  const budgetRec = UF.recommendUrlFindBudget({ backlog: urlFindBacklog, serpYield });
  const adaptive = process.env.GAP_URL_FIND_ADAPTIVE === '1';
  log(`URL_FIND paid SERP (14d, index-down/skipped rows excluded, BRO-8631): ${serpYield.accepted}/${serpYield.ran} accepted (raw ${serpYield.rawAccepted}/${serpYield.rawRan}; ${serpYield.excludedIndexDown} index-down rows, ${serpYield.skippedPaid} paid-skipped); backlog ${urlFindBacklog}; recommend x${budgetRec.multiplier} (${budgetRec.why})${adaptive ? ' APPLIED' : ' (advisory; GAP_URL_FIND_ADAPTIVE=1 applies it)'}`);
  if (adaptive && budgetRec.multiplier > 1) {
    // explicit operator env wins; SERP_QUERY_BUDGET still caps the total
    if (!process.env.SERP_QUERY_BUDGET) env.SERP_QUERY_BUDGET = String(budgetRec.serpQueries);
    if (!process.env.GAP_URL_FIND_MAX_PER_RUN) env.GAP_URL_FIND_MAX_PER_RUN = String(budgetRec.slots);
    if (!process.env.GAP_URL_FIND_SERP_MAX) env.GAP_URL_FIND_SERP_MAX = String(budgetRec.serpInvocations);
  }

  // BRO-8949: size the paid route's budget to its queue (last night's plan), BD_REQ_BUDGET as the floor.
  const paidQueue = prevPlan && Array.isArray(prevPlan.candidates) ? N.paidFetchQueue(prevPlan.candidates) : null;
  if (paidQueue !== null) {
    const pb = N.paidFetchBudget({ queue: paidQueue, env: process.env });
    env.BD_REQ_BUDGET = String(pb.budget);
    log(`PAID_FETCH budget: ${pb.budget} BD requests (${pb.why}; floor ${pb.floor}, max ${pb.max})`);
  }

  const recExit = driver(['--reconcile', ...dryFlag, `--summary=${recSum}`], env, 15);
  const recSummary = readJsonSafe(recSum) || {};
  const reopened = recSummary.reopened || 0;
  const superseded = recSummary.superseded || 0;
  const removed = recSummary.removed || 0; // BRO-8841

  let runExit = 0;
  let summary = null;
  if (!DRY) {
    runExit = driver([`--summary=${runSum}`], env, budget + 30);
    summary = readJsonSafe(runSum);
    if (runExit === 3) {
      log('driver reported the run lock busy');
      // The nightly holds the whole-run lock itself here, so the blocker is a live outlet lane (BRO-8288).
      let lane = null;
      try { lane = require('./lib/recovery-run-lock').readLaneHolders().find((h) => h.alive) || null; } catch { /* none */ }
      return finishRow(N.buildNightlyRow({ ...base, status: 'busy', busyHolder: require('./lib/gap-nightly-health').lockHolderInfo(lane) }), nightlyPath, ledgerPath);
    }
  }
  // BRO-7702: a bare push failure (nothing else went wrong: pushOnlyFailure) is
  // retried once more tonight instead of failing the night; a crash stays failed.
  let pushRetried = null;
  if (!DRY && runExit === 1 && summary && summary.pushFailed && summary.pushOnlyFailure) {
    const retrySum = path.join(STATE_DIR, 'retry-pending-summary.json');
    try { fs.unlinkSync(retrySum); } catch { /* none */ }
    const retryExit = driver(['--retry-pending', `--summary=${retrySum}`], env, 20);
    pushRetried = { exit: retryExit, landed: (readJsonSafe(retrySum) || {}).landed || 0 };
    log(`push retry: exit ${retryExit}, ${pushRetried.landed} review(s) landed`);
    if (retryExit === 0) { runExit = 0; summary.pushFailed = false; summary.pushRetried = pushRetried; summary.landed = (summary.landed || 0) + pushRetried.landed; }
  }
  // BRO-8580: paywalled _pending stubs the paid scraper cannot read. Never fails the night.
  if (!DRY && !timeBudgetSpent(startedAt, budget)) {
    log('recover-pending-subscriber-browser.js');
    const pr = spawnSync(process.execPath, [path.join(__dirname, 'recover-pending-subscriber-browser.js')], {
      cwd: ROOT, env: { ...process.env, ...env }, stdio: 'inherit', timeout: Math.max(60000, Math.min(30 * 60000, (budget * 60000) - (Date.now() - startedAt))), killSignal: 'SIGTERM',
    });
    log(`pending subscriber drain: exit ${pr.status === null ? 'killed' : pr.status}${pr.error ? ` (${pr.error.message})` : ''}`);
  } else if (!DRY) log('pending subscriber drain skipped: time budget spent');
  // BRO-8691: texts independent copies already matched are complete; close them so no route retries them.
  // Ledger-only (no fetch), so it runs whatever the time budget. Never fails the night.
  if (!DRY) {
    const cc = spawnSync(process.execPath, [path.join(__dirname, 'gap-close-corroborated.js'), '--apply', `--ledger=${runLedger}`], {
      cwd: ROOT, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 10 * 60000, killSignal: 'SIGTERM',
    });
    const out = String(cc.stdout || '').split('\n').filter((l) => /^gap-close-corroborated|^\s+(wrote|\[checkpoint\])/.test(l)).map((l) => l.trim());
    log(`corroborated-complete closer: exit ${cc.status === null ? 'killed' : cc.status}; ${out.join(' | ').slice(0, 500)}${cc.status ? ` ${String(cc.stderr || '').slice(-300)}` : ''}`);
  }
  let standing = null;
  // BRO-8949: close what the owner's standing answer covers (groups A, B, C; tonight's evidence) before the plan counts.
  if (!DRY && process.env.GAP_TERMINAL_STANDING !== '0') {
    const gt = spawnSync(process.execPath, [path.join(__dirname, 'gap-terminal.js'), '--apply-standing'], { cwd: ROOT, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 30 * 60000, killSignal: 'SIGTERM' });
    const tail = String(gt.stdout || '').trim().split('\n').filter((l) => /^(owner group|auto-terminal|standing|written|  \[checkpoint\])/.test(l)).join(' | ');
    log(`standing write-offs (gap-terminal --apply-standing): exit ${gt.status === null ? 'killed' : gt.status}; ${tail.slice(0, 500)}${gt.status !== 0 ? ` ${String(gt.stderr || '').slice(-300)}` : ''}`);
    standing = { exit: gt.status === null ? 'killed' : gt.status, written: Number((/written (\d+)/.exec(String(gt.stdout || '')) || [])[1] || 0), refused: require('./lib/gap-terminal').parseStandingRefusals(gt.stderr) };
  }
  // A round's "no paid fetch" is for its own fetching: this plan counts what is left and sizes the next night's paid budget.
  const planExit = driver(['--dry-run', `--json=${planPath}`], N.planEnv(env), 20);
  const plan = readJsonSafe(planPath);
  const counts = plan ? N.planCounts(plan.candidates, { terminal: plan.terminal }) : null;
  if (!plan) log(`plan unavailable (driver exit ${planExit}); counts left empty`);

  const status = DRY ? 'dry_run' : (runExit !== 0 || recExit !== 0) ? 'failed' : 'ran';
  // BRO-7171 Stage 4: the owner batch scripts/gap-terminal.js --owner-batch wrote, until answered.
  const ownerBatch = readJsonSafe(path.join(STATE_DIR, 'owner-batch-pending.json'));
  const row = N.buildNightlyRow({
    ...base, status, summary, counts, reopened, superseded, removed, ledgerRows: L.readRows(runLedger),
    driverExit: runExit || recExit, ownerBatch,
  });
  row.standingWriteOff = standing; // BRO-8949 ship-check: a failed/killed closer is on the row, not only in the log
  row.urlFindBudget = { serpYield, backlog: urlFindBacklog, recommended: budgetRec.multiplier, why: budgetRec.why, applied: adaptive && budgetRec.multiplier > 1 };
  // BRO-7702: the major-outlet full-text floor verdict rides on the row (and so the digest line).
  if (!DRY) row.outletFloors = outletFloorVerdict(runLedger);
  const code = finishRow(row, nightlyPath, ledgerPath);
  // BRO-8529: regenerate the owner's backlog page from tonight's plan + ledger. Never fails the night.
  if (plan && !DRY) { // a dry run must not overwrite the owner's page with diagnostic counts (Codex ship-check)
    const rep = spawnSync(process.execPath, [path.join(__dirname, 'gap-backlog-report.js'), `--plan=${planPath}`, `--ledger=${runLedger}`, `--nightly=${nightlyPath}`], { cwd: ROOT, encoding: 'utf8', timeout: 5 * 60000 });
    log(rep.status === 0 ? `backlog report: ${String(rep.stdout || '').trim().split('\n').pop()}` : `backlog report FAILED (exit ${rep.status}${rep.error ? `, ${rep.error.message}` : ''}): ${String(rep.stderr || '').slice(-300)}`);
  }
  if (DRY) { try { fs.unlinkSync(runLedger); } catch { /* none */ } }
  // BRO-8827 / BRO-9462: drain the Wayback prefix queue the run filled (prefix queries never run inside a review's
  // budget); the cached answers serve those reviews on the next pass. Never fails the night, never changes its exit.
  // BRO-8215: it runs LAST, after the whole-run lock is released. The lane needs no browser and no ledger write and
  // has its own lane.lock (wayback-query-plan drainPrefixQueue), like gap-url-find-sweep's lock-released gaps
  // (BRO-8866). Held under the run lock, its 120 min kept the 20-min opening-window job (subscriber text for
  // tonight's openings: The Stage, NYT, ...) refused with exit 3 until ~10:05Z every day from 2026-12-17.
  if (!DRY) {
    require('./lib/recovery-run-lock').releaseRunLock();
    runWaybackLane(env);
  }
  return status === 'failed' ? 1 : code;
}

/** BRO-10359: another round tonight when the time budget, not the plan, ended this one (N.catchUpDecision). */
function catchUp() {
  if (DRY || !finishedRow) return;
  const now = new Date();
  const d = N.catchUpDecision({ row: finishedRow, round: ROUND, localMinute: now.getHours() * 60 + now.getMinutes(), env: process.env });
  log(`catch-up: ${d.run ? `round ${ROUND + 1} in ${d.gapMin} min` : 'none'} (${d.why})`);
  if (!d.run) return;
  let justOpened = false;
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'shows.json'), 'utf8'));
    justOpened = require('./lib/gap-recovery-opening-window').selectOpeningWindowShows(Array.isArray(raw) ? raw : raw.shows, { days: 1 }).length > 0;
  } catch { justOpened = true; /* unknown: take the short round */ }
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, d.gapMin * 60000); // the run lock is free here
  const r = spawnSync(process.execPath, [__filename], { cwd: ROOT, env: N.catchUpEnv(process.env, ROUND + 1, { night: NIGHT, justOpened }), stdio: 'inherit' });
  log(`catch-up round ${ROUND + 1}: exit ${r.status === null ? 'killed' : r.status}${r.error ? ` (${r.error.message})` : ''}`);
}

try {
  process.exitCode = main();
  catchUp(); // after main(): lock released, row published; a round's own failure is on its own row
} catch (e) {
  console.error('FATAL:', e.stack || e.message);
  process.exitCode = 1;
}
