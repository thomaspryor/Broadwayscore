'use strict';
/**
 * repeat-failure-watch.js (BRO-10054): when an unattended job keeps failing on
 * main, start its repair without anyone having to notice.
 *
 * On 2026-12-27 the website could not deploy for 3h13m (49 failed deploys in a
 * row) and nothing acted: the deploy job muted its own notice whenever a newer
 * run was queued (always true during an outage), the notice was digest-only
 * anyway, and the streak counter only wrote a log line. The same shape hid 60
 * failed gitleaks runs and 41 failed corpus-drift runs that month.
 *
 * Pure rules here; the CLI (scripts/repeat-failure-watch.js) does the I/O. It
 * runs from vercel-deploy.yml's check-streak job (deploys only) and after every
 * landing from land.yml (~70 a day; half-hourly crons really run every 4-6 hours).
 *
 * One outage = one card: a START-NOW card per workflow, matched by ALERT-KEY.
 */
const { alertKeyToken, stampBody, carriesToken } = require('./alert-key.js');
const { isTerminalStateType } = require('./linear-state-types.js');
const { repeatFailureLabel } = require('./workflow-repeat-failures.js');
const { isSitePath } = require('./land-deploy-relevance.js');

const MIN = 60000;
const HOUR = 60 * MIN;
const DEPLOY = 'vercel-deploy.yml';

// Deploys: judged on the `deploy` job, because most green runs only ran the
// "is there anything to ship" gate and prove nothing. Replayed over Dec 14-27:
// 4 in a row happened twice, both real outages; the next longest streak was 2.
const JOB_RULES = { [DEPLOY]: { job: 'deploy', minFailures: 4, minSpanMin: 0 } };
// Everything else. The span drops short bursts that fix themselves
// (publish-show-refresh failed 7-8 times inside an hour, three times that month).
const DEFAULT_RULE = { job: null, minFailures: 6, minSpanMin: 90 };
// Weekly jobs never reach six inside the history window; they stay with
// check-cron-health.yml (cron-coverage.js checkScheduledFailureStreak).
const CANDIDATE_WINDOW_MS = 24 * HOUR;
const MAX_CANDIDATES = 30;
const MAX_CARDS_PER_SWEEP = 3;
const OPEN_CARD_FRESH_MS = 24 * HOUR;
const TWIN_WINDOW_MS = HOUR;

/** Workflows whose repeated red is not an unattended breakage, each with the reason. */
const EXCLUDED = {
  'test.yml': 'red-first-dispatch.js already starts a repair for a red main',
  'check-performance.yml': 'files its own fix card',
  'test-ugc.yml': 'files its own fix card',
  'check-cron-health.yml': 'red on purpose while any job it watches is unhealthy',
  'land.yml': 'a refused landing is a verdict on one branch, routed by land-alert.js',
  'execute-approved-fix.yml': 'fails on the plan it was given; the caller sees the result',
  'record-owner-answer.yml': 'fails on the answer it was given; the caller sees the result',
  'run-script.yml': 'fails on the command it was given; the caller sees the result',
  'add-requested-show.yml': 'fails on the request it was given; the caller sees the result',
};

const conditionKey = (workflow) => `repeat-failure:${workflow}`;
const ruleFor = (workflow) => JOB_RULES[workflow] || DEFAULT_RULE;
const workflowFile = (run) => String((run && run.path) || '').split('@')[0].split('/').pop();
const ms = (v) => { const t = Date.parse(v || ''); return Number.isFinite(t) ? t : null; };

/** One run's (or job's) conclusion as this rule sees it; null = says nothing either way. */
function outcomeOf(conclusion) {
  if (conclusion === 'success') return 'success';
  if (['failure', 'timed_out', 'startup_failure'].includes(conclusion)) return 'failure';
  return null; // cancelled, skipped, neutral, still running
}

/** Outcome of the named job. A gate-only run (job skipped or absent) says nothing. */
function jobOutcome(jobs, name) {
  const job = (jobs || []).find((j) => j.name === name);
  return job ? outcomeOf(job.conclusion) : null;
}

/** Workflow files with a failed run in the last 24h that no other route owns. */
function candidates(failedRuns, now) {
  const seen = new Set();
  for (const run of failedRuns || []) {
    const wf = workflowFile(run);
    const at = ms(run.created_at);
    if (!/\.ya?ml$/.test(wf) || Object.hasOwn(EXCLUDED, wf) || at === null || now - at > CANDIDATE_WINDOW_MS) continue;
    seen.add(wf);
  }
  return [...seen].slice(0, MAX_CANDIDATES);
}

/**
 * Walk attempts back from the newest until a success.
 * attempts: [{ id, at (ms), outcome, url }] in any order. `after` (ms) ignores
 * attempts at or before it, so a closed card's old failures never count twice.
 */
function currentStreak(attempts, { after = 0 } = {}) {
  const failures = [];
  const sorted = [...(attempts || [])].filter((a) => a.at > after).sort((a, b) => b.at - a.at || Number(b.id) - Number(a.id));
  for (const a of sorted) {
    if (a.outcome === 'success') break;
    if (a.outcome === 'failure') failures.push(a);
  }
  // No success seen: the streak may reach back past what was read.
  const open = !sorted.some((a) => a.outcome === 'success') && after === 0;
  return { count: failures.length, newest: failures[0] || null, oldest: failures[failures.length - 1] || null, open };
}

/**
 * The outage the streak amounts to, or null. `full`: more history exists than
 * was read, so a streak with no success in it started earlier than `since`.
 */
function streakFinding(workflow, attempts, { after = 0, now = Date.now(), full = false } = {}) {
  const rule = ruleFor(workflow);
  const s = currentStreak(attempts, { after });
  if (s.count < rule.minFailures) return null;
  const atLeast = full && s.open;
  if (!atLeast && s.newest.at - s.oldest.at < rule.minSpanMin * MIN) return null;
  if (now - s.newest.at > CANDIDATE_WINDOW_MS) return null;
  return { kind: 'streak', workflow, since: s.oldest.at, atLeast, count: s.count, runId: s.newest.id, url: s.newest.url };
}

/**
 * Is the live site too far behind main? Catches what a failure count cannot:
 * deploys that hang, are cancelled, or never start. Over Dec 14-27 live was
 * more than 90 minutes old only during the two real outages.
 * deploy: { createdMs, sha } | null (unknown: never files).
 * pendingFiles: files changed since that deploy, or null when unknown.
 */
const STALE_WITH_CHANGES_MIN = 90;
const STALE_ANY_MIN = 240; // the deploy gate ships at least every 3h whatever changed
function staleFinding(deploy, pendingFiles, { after = 0, now = Date.now() } = {}) {
  if (!deploy || !Number.isFinite(deploy.createdMs)) return null;
  const since = Math.max(deploy.createdMs, after);
  const ageMin = (now - since) / MIN;
  const pending = Array.isArray(pendingFiles) ? pendingFiles.find(isSitePath) : null;
  if (!(ageMin > STALE_ANY_MIN || (pending && ageMin > STALE_WITH_CHANGES_MIN))) return null;
  return { kind: 'stale', workflow: DEPLOY, since: deploy.createdMs, seenAt: now, ageMin: Math.round((now - deploy.createdMs) / MIN), pending: pending || null };
}

/** This workflow's cards, split into what matters for filing. */
function cardState(cards, workflow) {
  const token = alertKeyToken(conditionKey(workflow));
  const mine = (cards || []).filter((c) => carriesToken(c.description, token));
  const isOpen = (c) => !isTerminalStateType(c.state && c.state.type);
  const closedAt = mine.filter((c) => !isOpen(c)).map((c) => ms(c.completedAt) || ms(c.canceledAt) || ms(c.updatedAt) || 0);
  const open = mine.filter(isOpen);
  // A close while another card stayed open is a cancelled second copy, not the end of an outage.
  const firstOpen = Math.min(...open.map((c) => ms(c.createdAt) ?? Infinity));
  return { open, lastClosed: Math.max(0, ...closedAt.filter((t) => t <= firstOpen)) };
}

/** An open card touched in the last day is on it; no need to ask GitHub anything. */
function freshOpenCard(state, now) {
  return state.open.find((c) => now - (ms(c.updatedAt) || 0) < OPEN_CARD_FRESH_MS) || null;
}

/** An open card filed during THIS outage covers it, however quiet. An older quiet one does not. */
function coveringCard(state, finding, now) {
  return freshOpenCard(state, now) || state.open.find((c) => finding.atLeast || ms(c.createdAt) >= finding.since) || null;
}

/** Two runs can file at once. The oldest card wins; returns it when ours should go. */
function olderTwin(cards, workflow, mine, now) {
  const t = (c) => ms(c.createdAt) ?? Infinity;
  const num = (c) => Number(String(c.identifier).split('-')[1]);
  const others = cardState(cards, workflow).open.filter((c) => c.identifier !== mine.identifier && now - t(c) < TWIN_WINDOW_MS);
  return others.filter((c) => num(c) < num(mine)).sort((a, b) => num(a) - num(b))[0] || null;
}

const stamp = (t) => `${new Date(t).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

/** The START-NOW card. failedSteps: [{job, step}] from the newest failed run. */
function buildCard(finding, { name, failedSteps = [] } = {}) {
  const { workflow, since } = finding;
  const isDeploy = workflow === DEPLOY;
  const jobFlag = ruleFor(workflow).job ? ` --job=${ruleFor(workflow).job}` : '';
  const display = name || workflow;
  const start = `${stamp(since)}${finding.atLeast ? ' or earlier' : ''}`;
  const title = isDeploy ? `Website updates have not gone live since ${start}` : `${display} has failed every run since ${start}`;
  // A stale site often has an old green deploy as its newest: only a later one is proof.
  const sinceFlag = finding.kind === 'stale' ? ` --since=${new Date(finding.seenAt).toISOString()}` : '';
  const facts = finding.kind === 'stale'
    ? [`The newest live production build is ${finding.ageMin} minutes old${finding.pending ? ` and main has unshipped site changes (for example ${finding.pending})` : ''}.`,
      'Deploys may be failing, hanging, cancelled or not starting: read the latest runs of the workflow first.']
    : [`${workflow}: ${finding.count}${finding.atLeast ? ' or more' : ''} failed runs in a row on main${ruleFor(workflow).job ? ` (counting its ${ruleFor(workflow).job} job)` : ''}, first at ${start}.`,
      `Newest failed run: ${finding.url}`];
  for (const f of failedSteps) facts.push(`Failing step: ${f.job} / ${f.step || 'unknown step'}`);
  const rows = [...new Set([display, ...failedSteps.map((f) => `Workflow repeat-failure: ${repeatFailureLabel({ name: display, ...f })}`)])];
  const body = [
    'START-NOW: this job is failing over and over right now and nobody else has been told.',
    'START-NOW-READY: filed whole',
    `VERIFY: node scripts/check-workflow-run-status.js --workflow=${workflow} --branch=main --expect=success${jobFlag}${sinceFlag}`,
    '',
    ...facts,
    '',
    'What to do:',
    '1. If the job has gone green since, still find the reason it failed for so long before closing.',
    '2. Get it working: fix the cause in code, or back out the change that broke it (compare the first failed run with the last good one).',
    '3. Look for the same fault in other jobs and add a check that would have stopped it before it reached main.',
    ...(isDeploy ? ['4. Confirm the live site moved: node scripts/check-prod-deploy.js --json'] : []),
    '',
    'The owner is not told by this card and does not need to be. Filed by scripts/repeat-failure-watch.js.',
    '',
    ...rows.map((r) => `covers-digest-row: ${r}`),
  ].join('\n');
  return { title, description: stampBody(body, conditionKey(workflow)) };
}

module.exports = {
  DEPLOY, JOB_RULES, DEFAULT_RULE, EXCLUDED, MAX_CARDS_PER_SWEEP, conditionKey, ruleFor, workflowFile, outcomeOf, jobOutcome,
  candidates, currentStreak, streakFinding, staleFinding, cardState, freshOpenCard, coveringCard, olderTwin, buildCard,
};
