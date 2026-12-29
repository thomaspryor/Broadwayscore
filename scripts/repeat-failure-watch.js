#!/usr/bin/env node
'use strict';
/**
 * Starts a repair for any unattended job that keeps failing on main (BRO-10054).
 * Rules and reasons: scripts/lib/repeat-failure-watch.js.
 *
 *   node scripts/repeat-failure-watch.js [--only=<workflow.yml>] [--dry-run]
 *
 * --only judges one workflow's failure streak (vercel-deploy.yml's check-streak
 * job). Without it, every workflow that failed in the last 24h plus how old the
 * live site is (after each landing, land.yml).
 * Env: GH_TOKEN (actions:read), LINEAR_API_KEY, VERCEL_TOKEN (live site age),
 * and for the worker wake GITHUB_TOKEN + BOARD_WORKER_WAKE_ENABLED=true.
 * Advisory: a lookup that fails is a warning and files nothing; always exits 0
 * except on bad usage. Off switch: repo variable REPEAT_FAILURE_WATCH_DISABLED=true.
 * Actions logs are public: print workflow names and card ids only.
 */
const { execFile } = require('child_process');
const { promisify } = require('util');
const { hasHelpFlag } = require('./lib/cli-help.js');
const watch = require('./lib/repeat-failure-watch.js');
const { failedSteps } = require('./lib/workflow-repeat-failures.js');
const { alertKeyToken } = require('./lib/alert-key.js');

const REPO = 'thomaspryor/Broadwayscore';
const HISTORY = 100;          // runs read per workflow
const MAX_JOB_LOOKUPS = 30;   // per workflow judged on one job
const CARD_LOOKBACK_MS = 90 * 24 * 3600000;

async function ghApi(path) {
  const { stdout } = await promisify(execFile)('gh', ['api', path], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 30000 });
  return JSON.parse(stdout);
}

const jobsOf = async (api, id) => (await api(`repos/${REPO}/actions/runs/${id}/jobs?per_page=100`)).jobs || [];

/** Attempts back to the last success. `full` = stopped at a read limit before finding one. */
async function loadAttempts(workflow, { api, after = 0 }) {
  const { job } = watch.ruleFor(workflow);
  const runs = ((await api(`repos/${REPO}/actions/workflows/${workflow}/runs?branch=main&per_page=${HISTORY}`)).workflow_runs || [])
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  const attempts = [];
  let lookups = 0;
  let full = runs.length === HISTORY;
  for (const run of runs) {
    const at = Date.parse(run.created_at);
    if (at <= after) break;
    let outcome;
    if (!job) outcome = watch.outcomeOf(run.conclusion);
    else {
      if (run.status === 'queued' || run.conclusion === 'skipped') continue;
      if (++lookups > MAX_JOB_LOOKUPS) { full = true; break; }
      // Also reads the run that is calling us: its deploy job has already failed.
      outcome = watch.jobOutcome(await jobsOf(api, run.id), job);
    }
    if (!outcome) continue;
    attempts.push({ id: run.id, at, outcome, url: run.html_url, name: run.name });
    if (outcome === 'success') break;
  }
  return { attempts, full };
}

async function loadLive({ api, fetchDeploy }) {
  const deploy = await fetchDeploy();
  let pending = null;
  if (deploy.sha) {
    try { pending = require('./lib/land-deploy-relevance.js').pendingFromCompare(await api(`repos/${REPO}/compare/${deploy.sha}...main`)); }
    catch { console.warn('::warning::could not compare the live site with main; only the 4-hour limit applies'); }
  }
  return { deploy, pending };
}

async function closeCopy(linear, issue, twin) {
  const team = await linear.getTeam();
  const state = team.states.nodes.find((s) => s.type === 'canceled');
  await linear.createComment(issue.id, `Same outage as ${twin.identifier}, filed moments earlier by another run. Work continues there.`);
  await linear.updateIssue(issue.id, { stateId: state.id });
}

async function fileCard(finding, { api, linear, create, wake, settle, now, dryRun, log }) {
  let steps = [];
  if (finding.runId) {
    try { steps = failedSteps(await jobsOf(api, finding.runId)); } catch { /* the card still names the run */ }
  }
  const card = watch.buildCard(finding, { name: finding.name, failedSteps: steps });
  const unpickable = require('./lib/cloud-worker-pick.js').startNowUnpickableReason({ ...card, priority: 1, mode: 'dispatch' });
  if (unpickable) throw new Error(`card would never be picked (${unpickable.reason})`);
  if (dryRun) { log(`[dry-run] would file: ${card.title}`); return { status: 'dry-run', card }; }
  // newAnyway: "one card per outage" is decided above by exact key, and a title
  // guess must never swallow an outage.
  const { issue } = await create({ ...card, priority: 1, dispatch: true, newAnyway: true, source: 'repeat-failure-watch' });
  // The card exists from here on, so nothing below may stop the wake: two workers beat none.
  let twin = null;
  try {
    await settle();
    twin = watch.olderTwin(await cardsFor(linear, [finding.workflow], now), finding.workflow, issue, now);
    if (twin) await closeCopy(linear, issue, twin);
  } catch (e) {
    console.warn(`::warning::${issue.identifier}: could not check for a second copy (${String(e.message).split('\n')[0]})`);
    twin = null;
  }
  if (twin) {
    log(`${finding.workflow}: ${twin.identifier} already covers it; closed our copy ${issue.identifier}`);
    return { status: 'twin', identifier: twin.identifier };
  }
  const w = await wake({ reason: `repeat failure ${finding.workflow}` });
  log(`${finding.workflow}: repair requested on ${issue.identifier}${w.requested ? '' : ` (worker not asked for: ${w.why}; the next scheduled one takes it)`}`);
  return { status: 'filed', identifier: issue.identifier };
}

/**
 * Every card for these workflows, open or closed, in one Linear request. Searches the
 * bare token: Linear may store the line as `ALERT\-KEY:` (BRO-4623) and miss the full one.
 */
function cardsFor(linear, workflows, now) {
  return linear.listIssuesByProvenance({
    since: new Date(now - CARD_LOOKBACK_MS).toISOString(),
    descriptionMarkers: workflows.map((w) => alertKeyToken(watch.conditionKey(w))),
  });
}

/** Read-only: is this workflow in an outage no card covers? */
async function judge(workflow, { api, now, cards, live = null, streak = true }) {
  const state = watch.cardState(cards, workflow);
  const fresh = watch.freshOpenCard(state, now);
  if (fresh) return { status: 'covered', identifier: fresh.identifier };
  const after = state.lastClosed;
  let finding = null;
  if (streak) {
    const { attempts, full } = await loadAttempts(workflow, { api, after });
    finding = watch.streakFinding(workflow, attempts, { after, now, full });
    if (finding) finding.name = attempts[0].name;
  }
  if (!finding && live) finding = watch.staleFinding(live.deploy, live.pending, { after, now });
  if (!finding) return { status: 'ok' };
  const covering = watch.coveringCard(state, finding, now);
  return covering ? { status: 'covered', identifier: covering.identifier } : { status: 'outage', finding };
}

/** Judge all workflows at once, then file one at a time. */
async function run(workflows, deps, { live = null, streakOf = () => true } = {}) {
  const { now, log } = deps;
  const cards = await cardsFor(deps.linear, workflows, now);
  const warn = (workflow, e) => {
    console.warn(`::warning::${workflow}: could not check or file (${String(e.message).split('\n')[0]})`);
    return { workflow, status: 'error' };
  };
  const verdicts = await Promise.all(workflows.map((workflow) => judge(workflow, {
    ...deps, cards, live: workflow === watch.DEPLOY ? live : null, streak: streakOf(workflow),
  }).then((v) => ({ workflow, ...v }), (e) => warn(workflow, e))));
  const results = [];
  let filed = 0;
  for (const v of verdicts) {
    if (v.status === 'covered') log(`${v.workflow}: ${v.identifier} is already on it`);
    if (v.status === 'ok') log(`${v.workflow}: no repeated failure`);
    if (v.status !== 'outage') { results.push(v); continue; }
    if (filed >= watch.MAX_CARDS_PER_SWEEP) { log(`card limit reached; ${v.workflow} waits for the next run`); results.push({ ...v, status: 'limit' }); continue; }
    try {
      results.push({ workflow: v.workflow, ...(await fileCard(v.finding, deps)) });
      filed++;
    } catch (e) { results.push(warn(v.workflow, e)); }
  }
  return results;
}

async function sweep(deps) {
  const { api, now, log } = deps;
  const created = encodeURIComponent(`>=${new Date(now - 24 * 3600000).toISOString().slice(0, 19)}Z`);
  const [live, ...lists] = await Promise.all([
    loadLive(deps).catch((e) => { console.warn(`::warning::live site age unknown (${String(e.message).split('\n')[0]}); not judging it`); return null; }),
    ...['failure&page=1', 'failure&page=2', 'timed_out', 'startup_failure'].map((s) => api(`repos/${REPO}/actions/runs?status=${s}&branch=main&created=${created}&per_page=100`)),
  ]);
  if ((lists[1].workflow_runs || []).length === 100) console.warn('::warning::over 200 failed runs in 24 hours; the oldest were not looked at');
  const names = watch.candidates(lists.flatMap((l) => l.workflow_runs || []), now);
  const liveOld = live && watch.staleFinding(live.deploy, live.pending, { now });
  const order = [watch.DEPLOY, ...names.filter((n) => n !== watch.DEPLOY)].filter((n) => names.includes(n) || liveOld);
  if (!order.length) { log('no job failed in the last 24 hours'); return []; }
  return run(order, deps, { live, streakOf: (w) => names.includes(w) });
}

function realDeps({ dryRun }) {
  return {
    api: ghApi,
    linear: require('./lib/linear-client.js'),
    create: (o) => require('./lib/linear-issue-create.js').createLinearIssue(o),
    // land.yml runs on a land/ branch; the wake workflow must run from main.
    wake: ({ reason }) => require('./lib/board-worker-wake.js').requestWake({ env: { ...process.env, GITHUB_REF_NAME: 'main' }, reason }),
    fetchDeploy: () => require('./check-prod-deploy.js').fetchLatestProdDeploy(),
    // Lets a card another run filed in the same second show up in the re-read.
    settle: () => new Promise((r) => setTimeout(r, 5000)),
    now: Date.now(),
    log: (m) => console.log(`[repeat-failure-watch] ${m}`),
    dryRun,
  };
}

async function main(argv) {
  if (hasHelpFlag(argv)) { console.log('Usage: node scripts/repeat-failure-watch.js [--only=<workflow.yml>] [--dry-run]'); return; }
  const bad = argv.find((a) => a !== '--dry-run' && !/^--only=[\w.-]+\.ya?ml$/.test(a));
  if (bad) { console.error(`unknown option: ${bad}`); process.exit(2); }
  if (process.env.REPEAT_FAILURE_WATCH_DISABLED === 'true') { console.log('[repeat-failure-watch] off (REPEAT_FAILURE_WATCH_DISABLED=true)'); return; }
  const only = (argv.find((a) => a.startsWith('--only=')) || '').slice(7);
  const deps = realDeps({ dryRun: argv.includes('--dry-run') });
  if (only) await run([only], deps);
  else await sweep(deps);
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((e) => console.warn(`::warning::repeat-failure-watch could not finish: ${String(e.message).split('\n')[0]}`));
}

module.exports = { run, sweep };
