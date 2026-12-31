#!/usr/bin/env node
/**
 * sweep-open-backlog-acceptance.js — BRO-3551. SHADOW/report-only.
 *
 *   node scripts/sweep-open-backlog-acceptance.js            # normal run
 *   node scripts/sweep-open-backlog-acceptance.js --dry-run  # plan only, no checks run
 *   node scripts/sweep-open-backlog-acceptance.js --help
 *
 * The gap this closes: autonomous-acceptance-recheck.js only ever looks at
 * cards someone already claimed Done — it never asks whether a card that was
 * NEVER dispatched is already fixed. Measured live 2026-09-15: of 83 open
 * P1/P2 Backlog/Todo Linear issues that clear every headless-dispatch gate
 * (autofixFiledIssueGuard, then classifyHeadlessDispatchability's five
 * blockers), 29 (35%) already PASS their own acceptance command on main.
 * BRO-2511 is the motivating case — hand-dispatched, closed in 1m53s having
 * written zero code, because both cited failures were already fixed; its own
 * acceptance command would have answered that in 0.5s.
 *
 * This is a SWEEP, not a drain: it never closes, comments on, or otherwise
 * mutates a Linear issue. It re-runs each candidate's own acceptance command
 * against a fresh detached checkout of origin/main (the exact same
 * scripts/lib/acceptance-check-core.js runVerify() the nightly recheck and
 * notion-brain.js's close-time check both use — CLAUDE.md §15) and writes a
 * report of which ones already pass. A passing command alone proves only
 * that the CARD'S OWN bar is cleared, not that it covers what the card was
 * about (ship-check finding on the original proposal), so this script still
 * never closes anything. Since BRO-7139 (owner-approved plan) the separate
 * close-stuck-verified-cards.js reads this report and closes a Backlog/Todo
 * card only when the command is a single test file AND a commit that
 * finishes the card changed that test (rules: lib/stuck-card-closer.js).
 *
 * Selection lives in scripts/lib/autonomous-recheck-core.js's
 * selectOpenBacklogSweepCandidates (unit-tested there and in
 * scripts/lib/linear-open-backlog-source.test.mjs); the Linear fetch lives in
 * scripts/lib/linear-open-backlog-source.js. This file is I/O glue only —
 * same split as autonomous-acceptance-recheck.js / autonomous-recheck-core.js.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');

// Nested client and cleanup messages can include raw exceptions. In this
// standalone CLI only, reserve the public streams for the safe messages below.
// Importing the module must leave the caller's console untouched.
const output = new console.Console(process.stdout, process.stderr);
if (require.main === module) {
  require('./lib/linear-usage-ledger.js').setDiagnosticSink(output.error.bind(output));
  const hidden = () => output.error('[open-backlog-sweep] dependency diagnostic withheld');
  for (const method of ['log', 'info', 'debug', 'warn', 'error']) console[method] = hidden;
}

const { hasHelpFlag } = require('./lib/cli-help.js');
const { findClaimedTask } = require('./lib/autonomous-triage-core.js');
const { makeFreshCheckout: freshCheckout, removeCheckout, runVerify, CHECK_TIMEOUT_MS } = require('./lib/acceptance-check-core.js');
const { selectOpenBacklogSweepCandidates } = require('./lib/autonomous-recheck-core.js');
const { fetchOpenBacklogSweepCandidates } = require('./lib/linear-open-backlog-source.js');
const { parseLandingRows, findCardLanding, cardTestPath } = require('./lib/stuck-card-closer.js');
const prepass = require('./lib/verify-prepass-guard.js');

const REPO = path.join(__dirname, '..');
const REPORT_PATH = path.join(REPO, 'data', 'audit', 'open-backlog-acceptance-sweep.json');
const LANDINGS_PATH = path.join(REPO, 'data', 'audit', 'landings.jsonl');
const DEFAULT_LIMIT = 30; // bounded work: one candidate can cost up to 2 x CHECK_TIMEOUT_MS
const RUN_DEADLINE_MS = 20 * 60 * 1000; // matches autonomous-acceptance-recheck.js's own run budget
const MIN_REMAINING_MS_TO_START = 60 * 1000;

const USAGE = `sweep-open-backlog-acceptance.js — report-only: which open P1/P2 Backlog/Todo
Linear issues already pass their OWN acceptance command on main (BRO-3551).

Usage:
  node scripts/sweep-open-backlog-acceptance.js [--limit 30] [--time-budget-min 20]
  node scripts/sweep-open-backlog-acceptance.js --dry-run   plan only — no checks run, no report write
  node scripts/sweep-open-backlog-acceptance.js --mark-prepassed
                            (BRO-8525) after the sweep, comment a VERIFY-PREPASSED marker on each open card whose
                            own check already passes on main with no landing naming it (the only Linear write here)
  node scripts/sweep-open-backlog-acceptance.js --help

SHADOW: never closes or otherwise mutates a Linear issue; only --mark-prepassed (opt-in) comments. Writes
${path.relative(REPO, REPORT_PATH)} — a candidate list for a human (or the morning
digest) to act on, never a state mutation on its own.`;

function parseArgs(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (!t.startsWith('--')) continue;
    const k = t.slice(2);
    const n = argv[i + 1];
    if (n === undefined || n.startsWith('--')) a[k] = true;
    else { a[k] = n; i++; }
  }
  return a;
}

// Same shared-task snapshot the triage pass and the nightly recheck use, so
// "someone is working this" means the same thing everywhere (CLAUDE.md §15).
function loadSharedTaskState() {
  const dir = path.join(os.homedir(), '.claude', 'tasks', process.env.CLAUDE_CODE_TASK_LIST_ID || 'broadwayscore');
  let notionMap = {};
  try { notionMap = JSON.parse(fs.readFileSync(path.join(dir, '.notion-map.json'), 'utf8')); } catch { /* no map yet */ }
  let files;
  try { files = fs.readdirSync(dir); } catch { return { notionMap: {}, tasksById: {} }; }
  const tasksById = {};
  for (const f of files) {
    const m = /^(\d+)\.json$/.exec(f);
    if (!m) continue;
    const filePath = path.join(dir, f);
    try {
      const task = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      task._mtimeMs = fs.statSync(filePath).mtimeMs;
      tasksById[m[1]] = task;
    } catch { /* skip corrupt */ }
  }
  return { notionMap, tasksById };
}

function makeFreshCheckout() {
  return freshCheckout({ repo: REPO, prefix: 'open-backlog-sweep-' });
}

const cardId = value => typeof value === 'string' && /^BRO-[0-9]{1,10}$/.test(value) ? value : null;
const commitId = value => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value) ? value : null;
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
function timestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)) return null;
  return Number.isFinite(Date.parse(value)) ? value : null;
}

// BRO-10070. The closer needs single-file test evidence. Get the names from
// Git, never from task text or the working tree. No inventory means no such
// evidence for ANY row. A partial list could accidentally hide a duplicate.
function trackedTests({ wt, sha }) {
  if (!commitId(sha) || !wt) return null;
  try {
    const tree = execFileSync('git', ['--no-replace-objects', 'ls-tree', '-rz', sha, '--', 'scripts', 'tests', 'src'], {
      // GIT_NO_LAZY_FETCH, not --no-lazy-fetch: git before 2.45 (cloud containers) rejects the flag.
      cwd: wt, env: { ...process.env, GIT_NO_LAZY_FETCH: '1' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000, maxBuffer: 16 * 1024 * 1024,
    });
    const files = new Map();
    for (const entry of tree.split('\0')) {
      const match = /^100(?:644|755) blob [a-f0-9]{40}\t((?:scripts|tests|src)\/(?:[\w@.-]+\/)*[\w@.-]+\.test\.(?:js|mjs|cjs))$/.exec(entry);
      if (match) files.set(match[1], 'node --test ' + match[1]);
    }
    return { sha, files };
  } catch {
    output.error('[open-backlog-sweep] test inventory unavailable, automatic closing evidence withheld');
    return null;
  }
}

// One explicit output schema for every path, including early errors. Nothing
// here changes buildReport, the private marker, or the checks being run.
function publicReport(report, inventory) {
  const rows = key => Array.isArray(report[key]) ? report[key] : [];
  const valid = r => cardId(r?.id);
  const ids = key => rows(key).filter(valid).map(({ id }) => ({ id }));
  const checkoutSha = commitId(report.checkoutSha);
  const passed = rows('alreadyDone');
  const invalidIds = ['alreadyDone', 'genericVerify', 'prepassed', 'failing', 'unverifiable', 'landedButOpen']
    .some(key => rows(key).some(r => !valid(r)));
  const verified = checkoutSha && inventory?.sha === checkoutSha && !invalidIds;
  const counts = report.counts || {};
  return {
    generatedAt: timestamp(report.generatedAt),
    shadow: true,
    checkoutSha,
    totalCandidates: count(report.totalCandidates),
    eligibleCandidates: count(report.eligibleCandidates),
    checked: count(report.checked),
    // Aggregate totals always describe the checks actually run. Signal any
    // omitted rows explicitly and fail closed on *all* passing evidence.
    truncated: !!(report.truncated || report.fetchError || invalidIds || (passed.length && !verified)),
    fetchError: report.fetchError ? 'Sweep unavailable' : null,
    counts: {
      pass: count(counts.pass), fail: count(counts.fail), unverifiable: count(counts.unverifiable),
      generic: count(counts.generic), prepassed: count(counts.prepassed),
    },
    genericVerify: ids('genericVerify'),
    prepassed: ids('prepassed'),
    // Match planBacklogCandidates exactly. It counts paths shared with retry
    // rows before skipping those rows. Do not discard them or their paths.
    alreadyDone: passed.filter(valid).map(r => ({
      id: r.id,
      verifyCmd: verified ? inventory.files.get(cardTestPath(r.verifyCmd)) || null : null,
      detail: /retry|flak/i.test(String(r.detail || '')) ? 'passed on retry' : null,
    })),
    failing: ids('failing'),
    unverifiable: ids('unverifiable'),
    landedButOpen: rows('landedButOpen').filter(valid).map(r => ({
      id: r.id, sha: commitId(r.sha), landedAt: timestamp(r.landedAt),
    })),
  };
}

function writeReport(report, inventory) {
  const safe = publicReport(report, inventory);
  if (safe.truncated && !report.truncated) output.error('[open-backlog-sweep] incomplete public evidence, automatic closing withheld');
  fs.mkdirSync(path.dirname(REPORT_PATH), { recursive: true });
  const tmp = REPORT_PATH + '.' + randomUUID() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(safe, null, 2) + '\n', { flag: 'wx' });
  try { fs.renameSync(tmp, REPORT_PATH); }
  finally { fs.rmSync(tmp, { force: true }); }
  return safe;
}

// `truncated` covers TWO independent ways this report can be partial (Codex
// ship-check finding): the Linear FETCH hit its page/deadline cap
// (fetchTruncated), or more eligible candidates existed than the run's
// --limit/time budget let it check (selectionTruncated — eligibleCandidates
// > checked). Collapsing both into one boolean would let a selection-capped
// run claim `truncated: false` and read as a complete sweep when most of the
// backlog was never even attempted. `checkoutSha` pins exactly which commit
// each verdict was measured against — without it a passing verdict has no
// way to be re-verified or trusted after main moves on (rollback/provenance
// gap, Codex finding). `shadow: true` matches the sibling nightly recheck
// ledger's own convention (autonomous-acceptance-recheck.js) marking every
// row as report-only, never a state mutation.
function buildReport({ generatedAt, totalCandidates, eligibleCandidates, results, fetchTruncated, fetchError, checkoutSha = null, landings = [] }) {
  const passed = results.filter(r => r.status === 'pass');
  const failed = results.filter(r => r.status === 'fail');
  const unverifiable = results.filter(r => r.status === 'unverifiable');
  // BRO-8525: a card whose VERIFY cannot tell its problem from any other (project-wide check), and a card
  // whose own check already passes on main with no landing naming it (it passed before the work, or the
  // work shipped unnamed). Both are VERIFYs that cannot prove the card's problem is fixed.
  const genericRows = results.filter(r => prepass.isGenericVerify(r.verifyCmd));
  // Unreadable ledger (landings === null): "no landing" is unknown, so nothing is classified as pre-passing.
  const prepassedRows = Array.isArray(landings) ? passed.filter(r => !prepass.isGenericVerify(r.verifyCmd) && !findCardLanding(r.cardId, landings)) : [];
  const selectionTruncated = Number.isFinite(eligibleCandidates) && eligibleCandidates > results.length;
  return {
    generatedAt,
    shadow: true,
    checkoutSha,
    totalCandidates,
    eligibleCandidates: Number.isFinite(eligibleCandidates) ? eligibleCandidates : results.length,
    checked: results.length,
    truncated: !!fetchTruncated || selectionTruncated,
    fetchError: fetchError || null,
    counts: { pass: passed.length, fail: failed.length, unverifiable: unverifiable.length, generic: genericRows.length, prepassed: prepassedRows.length },
    // The whole point: cards a human can close today because their own bar
    // is already cleared on main. Never auto-closed — see file header. Detail
    // ("passed on retry (first run flaked)") is kept, not just on failures —
    // a card that only passed after a retry is worth a human's extra glance.
    genericVerify: genericRows.map(r => ({ id: r.cardId, name: r.name, verifyCmd: r.verifyCmd, status: r.status })),
    prepassed: prepassedRows.map(r => ({ id: r.cardId, name: r.name, verifyCmd: r.verifyCmd })),
    alreadyDone: passed.map(r => ({ id: r.cardId, name: r.name, verifyCmd: r.verifyCmd, detail: r.detail || null })),
    failing: failed.map(r => ({ id: r.cardId, name: r.name, verifyCmd: r.verifyCmd, detail: r.detail })),
    // Per-card detail (ship-check finding) — previously only pass/fail cards
    // got a reason; a human couldn't tell WHY a card was unverifiable without
    // re-running it themselves.
    unverifiable: unverifiable.map(r => ({ id: r.cardId, name: r.name, verifyCmd: r.verifyCmd, detail: r.detail })),
    // BRO-3034 #1a: the strongest subset of alreadyDone. Its own check passes
    // on main AND a land/ branch naming it reached main (data/audit/
    // landings.jsonl, written by land.yml), so the work shipped and only the
    // board still says Backlog/Todo (BRO-2942 was exactly this). Report-only,
    // like everything here; the landing ledger is used instead of git history
    // because this runs on a depth-1 checkout.
    landedButOpen: passed
      .map(r => ({ r, landing: findCardLanding(r.cardId, landings || []) }))
      .filter(x => x.landing)
      .map(({ r, landing }) => ({ id: r.cardId, name: r.name, branch: landing.branch, sha: landing.sha, landedAt: landing.ts })),
  };
}

// BRO-8525: record the marker the Done gate and nightly recheck read (idempotent per card + command).
async function markPrepassed(report, deps = {}) {
  const client = deps.client || require('./lib/linear-client.js');
  const marked = [];
  for (const c of report.prepassed) {
    try {
      const issue = await client.getIssue(c.id);
      if (!issue) continue;
      // Full comment read: a marker older than the newest 20 comments must be seen, or a rerun posts a duplicate.
      const texts = [issue.description, ...(await prepass.gateCommentBodies(issue, async (id) => (await client.listIssueComments([id])).get(id)))];
      if (prepass.isPrepassed(c.verifyCmd, texts)) continue;
      const marker = prepass.buildPrepassMarker({ sha: report.checkoutSha, cmd: c.verifyCmd, reason: 'open-backlog sweep: passes on origin/main with no landing naming this card' });
      await client.createComment(issue.id, `${marker}\n\nThis card's VERIFY already passes on main, so it cannot prove the work is done (BRO-8525). Closing on it is refused; add a check that fails before the work, or cite PR-EVIDENCE for the landed fix.`);
      marked.push(c.id);
    } catch {
      output.error('[open-backlog-sweep] could not mark a pre-passing check');
    }
  }
  output.error('[open-backlog-sweep] pre-passed markers written:', marked.length);
  return marked;
}

async function main(argv = process.argv.slice(2)) {
  if (hasHelpFlag(argv)) { output.log(USAGE); return; }
  const args = parseArgs(argv);
  const dryRun = !!args['dry-run'];
  const limit = Math.max(1, Number(args.limit) || DEFAULT_LIMIT);
  let timeBudgetMs = RUN_DEADLINE_MS;
  if (args['time-budget-min'] !== undefined) {
    const parsed = Number(args['time-budget-min']);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      output.error('Error: --time-budget-min must be a positive number');
      process.exit(1);
    }
    timeBudgetMs = parsed * 60 * 1000;
  }

  const fetchResult = await fetchOpenBacklogSweepCandidates();
  if (fetchResult.error) {
    output.error('[open-backlog-sweep] Linear fetch failed');
    if (!dryRun) writeReport(buildReport({ generatedAt: new Date().toISOString(), totalCandidates: 0, eligibleCandidates: 0, results: [], fetchTruncated: true, fetchError: fetchResult.error }));
    // Non-zero exit (ship-check finding): unlike the nightly recheck, this
    // sweep has only ONE candidate source. A dead LINEAR_API_KEY or GraphQL
    // outage must not look identical to "nothing to sweep tonight" to a
    // future cron/alerting wrapper.
    process.exitCode = 1;
    return;
  }
  if (fetchResult.truncated) {
    output.error('[open-backlog-sweep] WARN the Linear listing was truncated (page/deadline cap) — some candidates may be missing');
  }
  output.error(`[open-backlog-sweep] ${fetchResult.candidates.length} open (non-terminal) issue(s) fetched from Linear`);

  const taskState = loadSharedTaskState();
  const eligible = selectOpenBacklogSweepCandidates({
    issues: fetchResult.candidates,
    isClaimed: cardId => !!findClaimedTask(cardId, taskState),
  });
  const targets = eligible.slice(0, limit);
  if (eligible.length > targets.length) {
    output.error(`[open-backlog-sweep] WARN ${eligible.length} candidate(s) are eligible but --limit ${limit} caps this run to ${targets.length} — the rest are not yet checked (no rotation across runs; re-run with a higher --limit or narrow the backlog first)`);
  }

  output.error(`[open-backlog-sweep] ${eligible.length} candidate(s) clear the headless-dispatch gate (autofixFiledIssueGuard + classifyHeadlessDispatchability) and carry a safe-form acceptance command; checking ${targets.length} this run`);

  if (dryRun) {
    output.log('[open-backlog-sweep] dry run, selected:', targets.length);
    return;
  }
  if (!targets.length) {
    writeReport(buildReport({ generatedAt: new Date().toISOString(), totalCandidates: fetchResult.candidates.length, eligibleCandidates: eligible.length, results: [], fetchTruncated: fetchResult.truncated }));
    return;
  }

  const deadline = Date.now() + timeBudgetMs;
  let checkout;
  try { checkout = makeFreshCheckout(); }
  catch (err) {
    output.error('[open-backlog-sweep] could not build a fresh main checkout');
    writeReport(buildReport({ generatedAt: new Date().toISOString(), totalCandidates: fetchResult.candidates.length, eligibleCandidates: eligible.length, results: [], fetchTruncated: true, fetchError: `checkout failed: ${String(err.message).slice(0, 200)}` }));
    return;
  }

  const results = [];
  let inventory;
  try {
    inventory = trackedTests(checkout);
    for (const t of targets) {
      const remainingMs = deadline - Date.now();
      if (remainingMs < MIN_REMAINING_MS_TO_START) {
        output.error(`[open-backlog-sweep] time budget spent — deferring ${targets.length - results.length} candidate(s) to the next run`);
        break;
      }
      // prepared: checkout.prepared (ship-check finding) — without it, a
      // checkout whose node_modules link failed still executes every command
      // and scores it pass/fail instead of the correct 'unverifiable',
      // silently corrupting the one claim this feature exists to make
      // trustworthy. scripts/reconcile-landed-but-open.js and scripts/audit-
      // card-relevance.js both pass this; the sibling autonomous-acceptance-
      // recheck.js does not (its own pre-existing gap, not fixed here).
      const r = { ...t, ...runVerify(checkout.wt, t.verifyCmd, { timeoutMs: Math.min(CHECK_TIMEOUT_MS, Math.floor(remainingMs / 2)), prepared: checkout.prepared, unpreparedReason: checkout.unpreparedReason }) };
      results.push(r);
    }
  } finally {
    removeCheckout(checkout);
  }

  let landings = null;
  try { landings = parseLandingRows(fs.readFileSync(LANDINGS_PATH, 'utf8')); }
  catch { output.error('[open-backlog-sweep] landing ledger unreadable, no pre-passing checks marked'); }
  const internal = buildReport({
    generatedAt: new Date().toISOString(),
    totalCandidates: fetchResult.candidates.length,
    eligibleCandidates: eligible.length,
    results,
    fetchTruncated: fetchResult.truncated,
    checkoutSha: checkout.sha,
    landings,
  });
  const report = writeReport(internal, inventory);
  if (args['mark-prepassed']) await markPrepassed(internal);
  output.log(`[open-backlog-sweep] ${report.counts.generic} generic VERIFY, ${report.counts.prepassed} pre-passing with no landing`);
  output.log(`[open-backlog-sweep] ${report.counts.pass} already done (${report.landedButOpen.length} with a landing naming the card), ${report.counts.fail} still fail, ${report.counts.unverifiable} unverifiable (of ${report.checked} checked, ${report.totalCandidates} candidates fetched)`);
  output.log(`Report written: ${path.relative(REPO, REPORT_PATH)}`);

  if (process.env.GITHUB_STEP_SUMMARY) {
    const summary = [
      '## Open Backlog Acceptance Sweep (BRO-3551)',
      '',
      `| Metric | Count |`,
      `|--------|-------|`,
      `| Candidates fetched | ${report.totalCandidates} |`,
      `| Checked this run | ${report.checked} |`,
      `| Already done (own command passes) | ${report.counts.pass} |`,
      `| Still fails | ${report.counts.fail} |`,
      `| Unverifiable | ${report.counts.unverifiable} |`,
      '| Passing with a recorded landing | ' + report.landedButOpen.length + ' |',
      '| Partial report | ' + (report.truncated ? 'yes' : 'no') + ' |',
      '',
    ].join('\n');
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  }
}

if (require.main === module) main().catch(() => {
  output.error('[open-backlog-sweep] fatal error, sweep incomplete');
  process.exitCode = 1;
});

module.exports = { parseArgs, buildReport, markPrepassed, publicReport, trackedTests, writeReport, REPORT_PATH, DEFAULT_LIMIT, USAGE };
