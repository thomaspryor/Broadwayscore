#!/usr/bin/env node
'use strict';
// BRO-6134 stage 1: hourly outside-signal health alarm for the Codex lanes.
// Reads git landings, the runner's BRO-4745 summaries and stand-down notes, the codex-runner.yml run
// list and the stored login's public stamps on BRO-4799 (never the encrypted login), runs the
// pure scripts/lib/codex-lane-health.js, and files ONE Linear card per lane:class confirmed on two
// consecutive hourly evaluations: with --armed (the scheduled job) for the armed classes only
// (ARMED_CLASSES there; BRO-10173), with --alert for every class. A bare run only reports.
// An unreadable source is "health unknown", never a breach.
// BRO-10027: it also reads the runner's hand-back notes of the last 48h, to see one named check
// turning back several different cards (class repeat-rejection:<check>). That source is advisory:
// unreadable, it is a fact in the report and nothing else changes.
//
//   node scripts/codex-lane-alarm.js [--armed | --alert] [--strict [--unknown-ok | --repeat-only[=SLUG]]] [--out=FILE] [--dump-sources=DIR]
// Exit: 0 ran (cards, if any, filed) | 1 --strict and a confirmed breach | 2 no source readable
//       | 3 a card this run should have filed has no tracker.
if (require.main === module && (process.argv.includes('--help') || process.argv.includes('-h'))) {
  console.log('Usage: node scripts/codex-lane-alarm.js [--armed | --alert] [--strict [--unknown-ok | --repeat-only[=SLUG]]] [--out=FILE] [--dump-sources=DIR]\nHourly Codex lane health from outside signals (BRO-6134). Reports only unless --armed (the scheduled job: files the armed classes, see ARMED_CLASSES in scripts/lib/codex-lane-health.js) or --alert (files every class).');
  process.exit(0);
}
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { LANDED_LOG_FORMAT, parseAuthMeta, BOUNCED_MARKER, landFailureNames } = require('./lib/codex-runner.js');
const { codexLandedEvents, confirmedBreaches, FLOORS, REPEAT_REJECTION, isRepeatRejection, isArmedClass, conditionSourceReadable, strictExitCode, alarmMode, alertPlan, NO_SOURCE_READABLE, HAND_BACKS_UNREADABLE } = require('./lib/codex-lane-health.js');

const KEY_PREFIX = 'codex-lane:';
const VERIFY = 'VERIFY: node --test tests/live/codex-lane-alarm-clean.test.mjs';
// BRO-10173: a repeat-rejection card verifies on its own class alone. The lane-wide test above is
// red whenever any watch-only class is breached, which would keep a fixed check's card open.
// A repeat-rejection card verifies on its own check: the test reads the slug from its name filter.
const verifyRepeat = (slug) => `VERIFY: node --test --test-name-pattern=${slug} tests/live/codex-repeat-rejection-clean.test.mjs`;
const arg = (n) => (process.argv.find((a) => a.startsWith(`--${n}=`)) || '').slice(n.length + 3) || null;
const flag = (n) => process.argv.includes(`--${n}`);

function readLanded() {
  try {
    // A shallow checkout sees one commit, which would read as "nothing landed" on every run.
    if (execFileSync('git', ['rev-parse', '--is-shallow-repository'], { encoding: 'utf8' }).trim() === 'true') return null;
    return execFileSync('git', ['log', 'origin/main', '--since=4 days ago', `--format=%ct000%x09${LANDED_LOG_FORMAT}`],
      { encoding: 'utf8', maxBuffer: 32 << 20 });
  } catch { return null; }
}

async function readSummaries(days = 4) {
  try {
    const { graphql } = require('./lib/linear-client.js');
    // BRO-9058: the log card rotates at Linear's 2000-comment cap, so read by title across cards.
    const out = await require('./lib/codex-runner-card.js').readRunnerComments(graphql, { sinceIso: new Date(Date.now() - days * 86400_000).toISOString() });
    // A runner that posts every ~2h leaves dozens in 4 days; none means the read is wrong, not the lane.
    return out.length ? out : null;
  } catch { return null; }
}

// The stored login's public stamps only (last_refresh, saved, access_expires); the encrypted blob is never kept.
async function readLogin() {
  try {
    const { graphql } = require('./lib/linear-client.js');
    const d = await graphql('query($id: String!) { issue(id: $id) { comments(first: 50) { nodes { body } } } }', { id: process.env.CODEX_AUTH_STORE_ISSUE || 'BRO-4799' });
    for (const c of (d.issue && d.issue.comments.nodes) || []) {
      const meta = parseAuthMeta(c.body);
      if (meta) return meta;
    }
    return null;
  } catch { return null; }
}

function readRuns() {
  try {
    const repo = process.env.GITHUB_REPOSITORY || 'thomaspryor/Broadwayscore';
    const out = execFileSync('gh', ['api', `repos/${repo}/actions/workflows/codex-runner.yml/runs?per_page=30`], { encoding: 'utf8', maxBuffer: 16 << 20 });
    return JSON.parse(out).workflow_runs || [];
  } catch { return null; }
}

/** The runner's hand-back notes of the last 48h -> [{ ms, card, names }], or null when unreadable. */
async function readHandBacks({ nowMs = Date.now(), list = null } = {}) {
  try {
    const read = list || require('./lib/linear-client.js').listRecentCommentsContaining;
    const rows = await read({ sinceIso: new Date(nowMs - 48 * 3600_000).toISOString(), text: BOUNCED_MARKER, max: 1000 });
    return rows.map((c) => ({ ms: Date.parse(c.createdAt), card: (c.issue && c.issue.identifier) || '?', names: landFailureNames(c.body) }))
      .filter((h) => Number.isFinite(h.ms));
  } catch { return null; }
}

/** PURE. The card a confirmed breach files: { title, description, hint }. */
function alertCard(b) {
  if (isRepeatRejection(b)) {
    return {
      title: `Codex runner: one check keeps turning back different cards: ${b.why.replace(/^.*?by the same check, /, '').slice(0, 110)}`,
      description: `Seen on two hourly checks in a row in the runner's hand-back notes. ${b.why}.\n\nThe lane is running; this is one land check refusing card after card. When several unrelated cards fail the same named check, the cause is usually the check or a rule Codex was never given, not the cards (BRO-10027 found both: a unit test that failed only inside the runner's own worktree, and the live-data marker rule missing from the runner prompt).\n\nTechnical: scripts/lib/codex-lane-health.js repeatRejections via scripts/codex-lane-alarm.js, names parsed by landFailureNames in scripts/lib/codex-runner.js. Read one of the named cards' "Codex runner: not landed" notes for the failure text.\n\nThis card is not cancelled when the alarm clears. The alarm clears once fewer than three different cards were turned back inside 24 hours, which also happens by itself as the notes age, so a passing VERIFY alone does not show a fix: close on the landed fix, or on proof that other work already fixed the check.`,
      hint: 'First run the named check on fresh main inside a worktree at .claude/worktrees/codex-runner and in any other checkout: if it differs, fix the check so it does not depend on where it runs. If it is the same in both, Codex is breaking a rule it is not told: add the rule and its self-check command to scripts/codex/runner-prompt.md. Do not raise repeatRejectMinCards to silence this.',
    };
  }
  return {
    title: `Codex ${b.lane} lane is not working (${b.cls}): ${b.why.slice(0, 80)}`,
    description: `Seen on two hourly checks in a row from outside signals (git landings, the BRO-4745 summaries, codex-runner.yml runs). ${b.why}.\n\nTechnical: scripts/lib/codex-lane-health.js via scripts/codex-lane-alarm.js (BRO-6134), .github/workflows/codex-lane-health.yml. Read the newest "## Codex runner" comments on BRO-4745 and the codex-runner.yml run log, fix the cause, then confirm with the VERIFY line.`,
    hint: 'Find why the lane stopped (lock, disk, usage limit, Done gate, quiet exit 0) and fix the cause, not the symptom. Do not loosen FLOORS in scripts/lib/codex-lane-health.js to silence this.',
  };
}

const toGhRuns = (runs) => (runs === null ? null : runs.map((r) => {
  const startMs = Date.parse(r.run_started_at || r.created_at);
  return { startMs, endMs: r.status === 'completed' ? Date.parse(r.updated_at) : null, durationMin: r.status === 'completed' ? (Date.parse(r.updated_at) - startMs) / 60000 : null, conclusion: r.status === 'completed' ? r.conclusion : null };
}));

async function main() {
  const landedRaw = readLanded();
  const summaries = await readSummaries();
  const runsRaw = readRuns();
  const login = await readLogin();
  const handBacks = await readHandBacks();
  const dump = arg('dump-sources');
  if (dump) {
    fs.mkdirSync(dump, { recursive: true });
    if (landedRaw !== null) fs.writeFileSync(path.join(dump, 'landed.log'), landedRaw);
    if (summaries !== null) fs.writeFileSync(path.join(dump, 'c4745.json'), JSON.stringify(summaries));
    if (runsRaw !== null) fs.writeFileSync(path.join(dump, 'runs.json'), JSON.stringify(runsRaw));
    if (login !== null) fs.writeFileSync(path.join(dump, 'login.json'), JSON.stringify(login));
    if (handBacks !== null) fs.writeFileSync(path.join(dump, 'hand-backs.json'), JSON.stringify(handBacks));
  }
  const inputs = {
    nowMs: Date.now(),
    landed: landedRaw === null ? null : codexLandedEvents(landedRaw),
    summaries,
    ghRuns: toGhRuns(runsRaw),
    lockAgeH: null, // read from the newest cloud lock-held stand-down note (codex-lane-health.js)
    login,
    handBacks,
  };
  if (inputs.landed === null && summaries === null && inputs.ghRuns === null) {
    console.error(NO_SOURCE_READABLE);
    return 2;
  }
  const { now, prev, confirmed } = confirmedBreaches(inputs);
  const lines = [`Codex lane health: ${now.status}${confirmed.length ? ` (${confirmed.length} confirmed)` : ''}`];
  for (const b of now.breaches) lines.push(`- ${b.lane}:${b.cls} ${confirmed.includes(b) ? '[confirmed]' : '[first hour]'} ${b.why}`);
  if (now.unknown.length) lines.push(`- health unknown (source unreadable): ${now.unknown.join(', ')}`);
  lines.push(`facts: ${JSON.stringify(now.facts)}  floors: ${JSON.stringify(FLOORS)}`);
  console.log(lines.join('\n'));
  if (arg('out')) fs.writeFileSync(arg('out'), JSON.stringify({ at: new Date().toISOString(), status: now.status, confirmed, breaches: now.breaches, unknown: now.unknown, facts: now.facts }, null, 2) + '\n');

  let dispatchFailed = false;
  // BRO-10173: the scheduled job runs --armed, so the armed classes file a card without anyone
  // setting a repo variable; a bare run stays report-only (alarmMode).
  const mode = alarmMode({ armed: flag('armed'), alert: flag('alert'), env: process.env });
  console.log(`mode: ${mode}`);
  if (mode !== 'shadow') {
    const { routeAlert, resolveCondition, loadLedger } = require('./lib/owner-alert-router');
    // Resolve only after two clean evaluations in a row (a condition hovering at a floor must not close a card mid-fix).
    const live = new Set([...now.breaches, ...prev.flatMap((p) => p.breaches)].map((b) => `${KEY_PREFIX}${b.lane}:${b.cls}`));
    // A repeat-rejection card stays open while its check is still at the card count inside the
    // window: a few quiet hours (usage limit, empty queue) are not a fix.
    for (const slug of now.repeatOpen) live.add(`${KEY_PREFIX}codex:${REPEAT_REJECTION}${slug}`);
    const ledger = loadLedger();
    const plan = alertPlan({
      mode, confirmed, liveKeys: live, conditions: (ledger && ledger.conditions) || {}, keyPrefix: KEY_PREFIX,
      // Only close a card when the source that raised it was readable and clean; unknown never resolves.
      sourceReadable: (key) => conditionSourceReadable(key, { unknown: now.unknown, handBacksReadable: handBacks !== null }),
    });
    for (const key of plan.toResolve) resolveCondition(key, { reason: 'codex-lane-alarm: healthy again' });
    const runId = process.env.GITHUB_RUN_ID;
    const dispatchAtFiling = runId ? { runId, runUrl: process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${runId}` : null } : undefined;
    if (plan.deferred) console.log(`   [alert] ${plan.deferred} more repeat-rejection check(s) confirmed, not carded yet (at most ${FLOORS.repeatRejectMaxOpenCards} such cards open at once)`);
    // A confirmed breach nobody is told about must at least be loud in the run (a plain log line is what was missed on Dec 28).
    for (const b of plan.watchOnly) console.log(`::warning::codex-lane-alarm: ${b.lane}:${b.cls} is confirmed and files no card (${isArmedClass(b.cls) ? 'the armed classes are switched off' : 'watch-only class'})`);
    for (const b of plan.toFile) {
      const key = `${KEY_PREFIX}${b.lane}:${b.cls}`;
      try {
        const r = await routeAlert({
          conditionKey: key,
          ...alertCard(b),
          severity: 'error', disposition: 'auto', cardAction: 'Fix', dispatchAtFiling,
          verify: isRepeatRejection(b)
            ? { line: verifyRepeat(b.cls.slice(REPEAT_REJECTION.length)), note: 'passes when this check is no longer at three different cards inside 24 hours; that also happens by itself as the notes age, so close on the landed fix, not on this passing alone' }
            : { line: VERIFY, note: 'passes only when no lane:class is confirmed breached on two consecutive hourly checks' },
        });
        console.log(`   [alert] ${key} -> ${r.action}${r.linearIdentifier ? ` (${r.linearIdentifier})` : ''}`);
        if (r.dispatchOk === false || ((r.action === 'auto' || r.action === 'silent') && !r.linearIdentifier)) dispatchFailed = true;
      } catch (e) { dispatchFailed = true; console.error(`[alert] routeAlert threw for ${key}: ${e.message}`); }
    }
  } else {
    for (const b of confirmed) console.log(`::warning::codex-lane-alarm: ${b.lane}:${b.cls} is confirmed and files no card (report-only run)`);
  }
  if (dispatchFailed) return 3;
  if (!flag('strict')) return 0;
  if (handBacks === null) console.error(HAND_BACKS_UNREADABLE);
  return strictExitCode({ confirmed, unknown: now.unknown, handBacksReadable: handBacks !== null, unknownOk: flag('unknown-ok'), repeatOnly: flag('repeat-only') || !!arg('repeat-only'), repeatOpen: now.repeatOpen, repeatCheck: arg('repeat-only') });
}

if (require.main === module) main().then((c) => process.exit(c), (e) => { console.error(e.stack || e.message); process.exit(2); });
module.exports = { toGhRuns, readSummaries, readRuns, readLogin, readHandBacks, alertCard };
