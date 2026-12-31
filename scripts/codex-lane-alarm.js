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
const { codexLandedEvents, confirmedBreaches, FLOORS, REPEAT_REJECTION, isRepeatRejection, isArmedClass, conditionSourceReadable, strictExitCode, alarmMode, alertPlan, liveConditionKeys, clearedRepeatCards, openRepeatCards, recurrenceNote, runnerLandedCards, repeatShownClean, isRepeatRejectionKey, NO_SOURCE_READABLE, HAND_BACKS_UNREADABLE } = require('./lib/codex-lane-health.js');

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

const HAND_BACK_MAX = 1000;
/**
 * The runner's hand-back notes of the last 48h -> [{ ms, card, names }], or null when unreadable.
 * The window is the one a repeat card's VERIFY judges (FLOORS.repeatCleanWindowH), never shorter
 * than the alarm's own 24h count needs with its hour-ago evaluation.
 */
const HAND_BACK_WINDOW_H = Math.max(48, FLOORS.repeatCleanWindowH, FLOORS.repeatRejectWindowH + 2);
async function readHandBacks({ nowMs = Date.now(), list = null } = {}) {
  try {
    const read = list || require('./lib/linear-client.js').listRecentCommentsContaining;
    const rows = await read({ sinceIso: new Date(nowMs - HAND_BACK_WINDOW_H * 3600_000).toISOString(), text: BOUNCED_MARKER, max: HAND_BACK_MAX });
    const out = rows.map((c) => ({ ms: Date.parse(c.createdAt), card: (c.issue && c.issue.identifier) || '?', names: landFailureNames(c.body) }))
      .filter((h) => Number.isFinite(h.ms));
    // The read stops at HAND_BACK_MAX notes: at the limit, older notes inside the window may be missing.
    // (Not enumerable: the notes stay a plain list to everything that compares or saves them.)
    Object.defineProperty(out, 'incomplete', { value: rows.length >= HAND_BACK_MAX });
    return out;
  } catch { return null; }
}

/**
 * BRO-10361. Which cleared repeat-rejection conditions still have their card open -> Map of ledger
 * key to card identifier. A card that cannot be read counts as open: the three-card limit then
 * errs toward filing fewer cards (said loudly by runAlerts), never more. A deleted card is gone.
 */
async function readRetainedRepeatCards(conditions, { nowMs = Date.now(), alsoKeys = new Set(), query = null } = {}) {
  return readOpenCards(clearedRepeatCards(conditions, KEY_PREFIX, { nowMs, alsoKeys }), { query });
}

/** Which of these cards are still open -> Map of ledger key to card identifier. Unreadable counts as open; a deleted card is gone. */
async function readOpenCards(cards, { query = null } = {}) {
  const { TERMINAL_STATE_TYPES } = require('./lib/linear-state-types.js');
  const open = new Map();
  if (!cards.length) return open;
  const client = require('./lib/linear-client.js');
  const run = query || client.graphql;
  for (const { key, identifier } of cards) {
    let isOpen = true;
    try {
      const d = await run('query($id: String!) { issue(id: $id) { archivedAt trashed state { type } } }', { id: identifier });
      const issue = d && d.issue;
      // An archived or trashed card is closed for this purpose.
      isOpen = !!issue && !issue.archivedAt && !issue.trashed && !TERMINAL_STATE_TYPES.includes(issue.state && issue.state.type);
    } catch (e) {
      // Linear answers a deleted id with "Entity not found: Issue", not a null issue.
      if (client.isIssueMissingOnRead(e)) isOpen = false;
      else console.error(`[alert] could not read ${identifier} for the open-card count (counted as open): ${e.message}`);
    }
    if (isOpen) open.set(key, identifier);
  }
  return open;
}

/** PURE. The card a confirmed breach files: { title, description, hint }. */
function alertCard(b) {
  if (isRepeatRejection(b)) {
    return {
      title: `Codex runner: one check keeps turning back different cards: ${b.why.replace(/^.*?by the same check, /, '').slice(0, 110)}`,
      description: `Seen on two hourly checks in a row in the runner's hand-back notes. ${b.why}.\n\nThe lane is running; this is one land check refusing card after card. When several unrelated cards fail the same named check, the cause is usually the check or a rule Codex was never given, not the cards (BRO-10027 found both: a unit test that failed only inside the runner's own worktree, and the live-data marker rule missing from the runner prompt).\n\nTechnical: scripts/lib/codex-lane-health.js repeatRejections via scripts/codex-lane-alarm.js, names parsed by landFailureNames in scripts/lib/codex-runner.js. Read one of the named cards' "Codex runner: not landed" notes for the failure text.\n\nThis card is not cancelled when the alarm clears. The alarm clears once fewer than three different cards were turned back inside 24 hours, which also happens by itself as the notes age, so that alone shows no fix. The VERIFY below asks for more: ${FLOORS.repeatCleanWindowH} hours with no Codex card turned back by this check while at least ${FLOORS.repeatCleanMinLanded} Codex cards landed. It cannot pass in the first ${FLOORS.repeatCleanWindowH} hours after a fix, so close on the landed fix, or on the passing VERIFY when other work already fixed the check.`,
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

/**
 * The alarm's card work for one run: close what cleared, file what the plan allows, and say loudly
 * what it could not card. Its own function (BRO-10361) so a test drives the real sequence with
 * the router and Linear stubbed (deps). -> { dispatchFailed, noteFailed, plan }
 */
async function runAlerts({ mode, now, prev, confirmed, handBacks, nowMs = Date.now(), env = process.env, deps = {} }) {
  const log = deps.log || console.log;
  if (mode === 'shadow') {
    for (const b of confirmed) log(`::warning::codex-lane-alarm: ${b.lane}:${b.cls} is confirmed and files no card (report-only run)`);
    return { dispatchFailed: false, noteFailed: false, plan: null };
  }
  let dispatchFailed = false;
  let noteFailed = false;
  const { routeAlert, resolveCondition, loadLedger } = deps.router || require('./lib/owner-alert-router');
  const comment = deps.createComment || ((id, body) => require('./lib/linear-client.js').createComment(id, body));
  const keyOf = (b) => `${KEY_PREFIX}${b.lane}:${b.cls}`;
  // Resolve only after two clean evaluations in a row (a condition hovering at a floor must not close a card mid-fix).
  const live = liveConditionKeys({ now, prev, keyPrefix: KEY_PREFIX });
  const ledger = loadLedger();
  const conditions = (ledger && ledger.conditions) || {};
  // BRO-10361: a repeat card outlives its condition (the count clears by ageing), so the
  // three-card limit and "this check already has a card" read the cards, not only the ledger.
  const retained = await readRetainedRepeatCards(conditions, { nowMs, alsoKeys: new Set(confirmed.map(keyOf)), query: deps.query });
  // The other way round: a card closed on its landed fix while the count has not aged out yet holds no place.
  const openConditionCards = openRepeatCards(conditions, KEY_PREFIX);
  const stillOpen = await readOpenCards(openConditionCards, { query: deps.query });
  const closedCardKeys = new Set(openConditionCards.filter((c) => !stillOpen.has(c.key)).map((c) => c.key));
  const plan = alertPlan({
    mode, confirmed, liveKeys: live, conditions, keyPrefix: KEY_PREFIX, retainedOpenKeys: new Set(retained.keys()), closedCardKeys,
    // Only close a card when the source that raised it was readable and clean; unknown never resolves.
    sourceReadable: (key) => conditionSourceReadable(key, { unknown: now.unknown, handBacksReadable: handBacks !== null }),
  });
  for (const key of plan.toResolve) resolveCondition(key, { reason: 'codex-lane-alarm: healthy again' });
  const runId = env.GITHUB_RUN_ID;
  const dispatchAtFiling = runId ? { runId, runUrl: env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${runId}` : null } : undefined;
  // A confirmed breach nobody is told about must at least be loud in the run (a plain log line is what was missed on Dec 28).
  if (plan.deferred) {
    const holders = [...new Set([
      ...Object.keys(conditions).filter((k) => k.startsWith(KEY_PREFIX) && isRepeatRejectionKey(k) && conditions[k] && conditions[k].status === 'open' && !closedCardKeys.has(k)).map((k) => conditions[k].linearIdentifier || k),
      ...retained.values(),
    ])];
    const held = confirmed.filter((b) => isRepeatRejection(b) && !plan.toFile.includes(b) && !plan.watchOnly.includes(b));
    log(`::warning::codex-lane-alarm: ${plan.deferred} check(s) confirmed turning back Codex cards got no card (${held.map((b) => b.cls.slice(REPEAT_REJECTION.length)).join(', ')}): ${FLOORS.repeatRejectMaxOpenCards} such cards are already open (${holders.join(', ')}). A card stops holding its place when it is closed, or ${FLOORS.repeatRetainedSlotH}h after its alarm cleared.`);
  }
  for (const b of plan.watchOnly) log(`::warning::codex-lane-alarm: ${b.lane}:${b.cls} is confirmed and files no card (${isArmedClass(b.cls) ? 'the armed classes are switched off' : 'watch-only class'})`);
  for (const b of plan.toFile) {
    const key = keyOf(b);
    // The check's own card is still open from an earlier burst: tell it what is failing now. Told
    // first, routed second: routing re-opens the ledger condition, after which this run's comment
    // would never be retried.
    const openCard = isRepeatRejection(b) ? retained.get(key) : null;
    if (openCard) {
      try { await comment(openCard, recurrenceNote(b)); log(`   [alert] ${openCard}: told that its check is turning cards back again`); }
      catch (e) { noteFailed = true; log(`::error::codex-lane-alarm: could not tell ${openCard} that its check is turning cards back again (${e.message}); the card is open but still describes the earlier burst only, and the next run tries again`); continue; }
    }
    try {
      const r = await routeAlert({
        conditionKey: key,
        ...alertCard(b),
        severity: 'error', disposition: 'auto', cardAction: 'Fix', dispatchAtFiling,
        verify: isRepeatRejection(b)
          ? { line: verifyRepeat(b.cls.slice(REPEAT_REJECTION.length)), note: `passes only when this check has turned back no Codex card for ${FLOORS.repeatCleanWindowH} hours while at least ${FLOORS.repeatCleanMinLanded} Codex cards landed; dropping below three cards inside 24 hours does not pass it, because that happens by itself as the notes age` }
          : { line: VERIFY, note: 'passes only when no lane:class is confirmed breached on two consecutive hourly checks' },
      });
      log(`   [alert] ${key} -> ${r.action}${r.linearIdentifier ? ` (${r.linearIdentifier})` : ''}`);
      if (r.dispatchOk === false || ((r.action === 'auto' || r.action === 'silent') && !r.linearIdentifier)) dispatchFailed = true;
    } catch (e) { dispatchFailed = true; console.error(`[alert] routeAlert threw for ${key}: ${e.message}`); }
  }
  return { dispatchFailed, noteFailed, plan };
}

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

  // BRO-10173: the scheduled job runs --armed, so the armed classes file a card without anyone
  // setting a repo variable; a bare run stays report-only (alarmMode).
  const mode = alarmMode({ armed: flag('armed'), alert: flag('alert'), env: process.env });
  console.log(`mode: ${mode}`);
  const { dispatchFailed, noteFailed } = await runAlerts({ mode, now, prev, confirmed, handBacks, nowMs: inputs.nowMs });
  // Exit 3 fails the job: a confirmed breach has no card, or its open card could not be told the check is failing again.
  if (dispatchFailed || noteFailed) return 3;
  if (!flag('strict')) return 0;
  if (handBacks === null) console.error(HAND_BACKS_UNREADABLE);
  // A repeat card's own VERIFY (--repeat-only=<slug>): the check must have been shown clean, not merely aged below the count (BRO-10361).
  const repeatCheck = arg('repeat-only');
  const shown = !repeatCheck ? null
    : handBacks && handBacks.incomplete ? { clean: false, why: `the read of hand-back notes stopped at its ${HAND_BACK_MAX}-note limit, so the last ${FLOORS.repeatCleanWindowH}h may be missing notes` }
      : repeatShownClean({ nowMs: inputs.nowMs, handBacks, slug: repeatCheck, landedCount: runnerLandedCards({ nowMs: inputs.nowMs, windowH: FLOORS.repeatCleanWindowH, summaries }) });
  if (shown) console.log(`repeat check ${repeatCheck}: ${shown.clean ? 'shown clean' : 'NOT shown clean'}: ${now.repeatOpen.includes(repeatCheck) ? 'still at three or more cards inside 24 hours; ' : ''}${shown.why}`);
  return strictExitCode({ confirmed, unknown: now.unknown, handBacksReadable: handBacks !== null, unknownOk: flag('unknown-ok'), repeatOnly: flag('repeat-only') || !!repeatCheck, repeatOpen: now.repeatOpen, repeatCheck, repeatClean: shown ? shown.clean : null });
}

if (require.main === module) main().then((c) => process.exit(c), (e) => { console.error(e.stack || e.message); process.exit(2); });
module.exports = { toGhRuns, readSummaries, readRuns, readLogin, readHandBacks, readRetainedRepeatCards, readOpenCards, runAlerts, alertCard, HAND_BACK_MAX };
