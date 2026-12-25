#!/usr/bin/env node
/**
 * linear-reclaim-abandoned.js — hand In Progress cards whose claiming session
 * died back to the board (BRO-5100). Runs hourly from land-retry-cancelled.yml
 * (`reclaim` job). Rules and their reasons: scripts/lib/linear-reclaim-abandoned.js.
 *
 * Usage: node scripts/linear-reclaim-abandoned.js [--dry-run] [--max=N]
 *
 * Stalled-session sweep (BRO-7183, run by the board-workers routine, docs/cloud-routines/board-workers.md):
 *   --stalled-sessions [--threshold-hours=12]   JSON list of In Progress cards idle 12h+ held by a cloud session
 *   --stall-act --from-json=<file> [--dry-run]  file: [{card, session|error}] from get_session; requeues the
 *                                               gone ones, records nudges, prints [{card, action, sessionId, message}]
 *   Rules: scripts/lib/stalled-session-sweep.js. Kill switch: STALL_SWEEP_DISABLE=1.
 *
 * Mac-held cards (BRO-7195, hourly from launchd com.broadwayscore.mac-stall-sweep):
 *   --mac-stall-sweep [--dry-run] [--threshold-hours=12]   In Progress cards idle 12h+ claimed by a local
 *       session on THIS machine whose session is not running, whose transcript has not changed in 12h and
 *       whose card has no dispatch-ledger row in 26h go back to Todo (Backlog after repeated reclaims).
 *       Rules: localStallAction in scripts/lib/stalled-session-sweep.js. Same kill switch.
 *
 * Silent headless dispatches and unseen failed Land runs (BRO-7554, hourly from the same workflow):
 *   --silent-dispatch-sweep [--requeue] [--dry-run]   cards whose newest "(headless)" Dispatched comment is 4h+ old with no
 *       report, claim, human comment, land/ push or landed commit since get a SILENT-DISPATCH note; with --requeue, ones
 *       26h+ old go back to Todo (Backlog after repeated reclaims) for a cloud worker. Also posts one LAND-FAILED-UNSEEN
 *       note when a land/ ref's latest Land run failed and the card never names the run. Rules: scripts/lib/silent-dispatch-sweep.js.
 *       Kill switch: SILENT_DISPATCH_SWEEP_DISABLE=1. Cloud-capable: no Mac state is read.
 *
 * Fails closed: if the land/ refs can't be read, it exits 1 before any write.
 * Kill switch: LINEAR_RECLAIM_KILL_SWITCH=1 (repo variable).
 */

'use strict';

const { execFileSync } = require('child_process');
const { isTerminalStateType } = require('./lib/linear-state-types.js');
const { hasHelpFlag } = require('./lib/cli-help.js');

const USAGE = 'usage: node scripts/linear-reclaim-abandoned.js [--dry-run] [--max=N] | --stalled-sessions [--threshold-hours=12] | --stall-act --from-json=<file> [--threshold-hours=12] [--dry-run] | --mac-stall-sweep [--threshold-hours=12] [--dry-run] | --silent-dispatch-sweep [--requeue] [--dry-run]';
if (hasHelpFlag(process.argv.slice(2))) {
  console.log(USAGE);
  process.exit(0);
}

require('./lib/load-env').loadEnv();

const dry = process.argv.includes('--dry-run');
const maxArg = (process.argv.find((a) => a.startsWith('--max=')) || '').slice('--max='.length);
if (maxArg && !(Number.isInteger(Number(maxArg)) && Number(maxArg) > 0)) { console.error(USAGE); process.exit(2); }
const repo = process.env.GITHUB_REPOSITORY || 'thomaspryor/Broadwayscore';

const ISSUE_QUERY = `query($id: String!) {
  issue(id: $id) { id identifier title description updatedAt state { name type } labels { nodes { name } }
    comments(first: 250) { nodes { body createdAt } } }
}`;

function gh(args) {
  const { runGhWithFallback } = require('./lib/land-retry-on-cancel');
  return JSON.parse(runGhWithFallback(args, { exec: execFileSync, fallbackToken: process.env.GH_FALLBACK_TOKEN }));
}

/** land/** ref name -> tip sha. Throws when GitHub can't be read (the caller stops). */
function landRefs() {
  return gh([`repos/${repo}/git/matching-refs/heads/land`])
    .filter((r) => r.ref.startsWith('refs/heads/land/'))
    .map((r) => ({ ref: r.ref.replace(/^refs\/heads\//, ''), sha: r.object.sha }));
}

/**
 * Later of the ref's latest Land run update and its tip commit date (a push after
 * the last run makes the ref live again), or null (counts as live) when neither reads.
 */
function lastActivityAt({ ref, sha }) {
  return landRefState({ ref, sha }).lastActivityAt;
}

/**
 * lastActivityAt plus noRunForTip (BRO-9301: the tip never got a Land run, so the
 * ref holds its card for NO_RUN_LIVE_MS only). A read error is never "no run".
 */
function landRefState({ ref, sha }, nowMs = Date.now()) {
  try {
    const { tipNeverRan, tipRunFailed } = require('./lib/linear-reclaim-abandoned.js');
    const run = (gh([`repos/${repo}/actions/workflows/land.yml/runs?branch=${encodeURIComponent(ref)}&per_page=1`]).workflow_runs || [])[0];
    const commit = gh([`repos/${repo}/commits/${sha}`]);
    const committedAt = commit && commit.commit && commit.commit.committer && commit.commit.committer.date;
    const dates = [run && (run.updated_at || run.created_at), committedAt]
      .filter((d) => Number.isFinite(Date.parse(d)));
    let noRunForTip = tipNeverRan({ tip: sha, latestRun: run || null, tipCommittedAt: committedAt || null, nowMs });
    if (noRunForTip) {
      // A dispatched Land run lists under main, not the ref: while one is live the tip may be landing.
      if (dispatchInFlightOnce()) noRunForTip = false;
      else {
        // Date the short window from the push, not the commit: a ref pushed today with an old commit is new.
        const pushedAt = lastPushAt(ref);
        if (pushedAt === null) noRunForTip = false;
        else dates.push(pushedAt);
      }
    }
    return {
      lastActivityAt: dates.length ? dates.sort((a, b) => Date.parse(b) - Date.parse(a))[0] : null,
      noRunForTip,
      // A dispatched Land run lists under main: while one is live the failed tip may be landing after all.
      failedRunForTip: tipRunFailed({ tip: sha, latestRun: run || null }) && !dispatchInFlightOnce(),
    };
  } catch (err) {
    console.log(`::warning::${ref}: age unknown (${String(err.message).split('\n')[0]}); treated as live`);
    return { lastActivityAt: null, noRunForTip: false };
  }
}

let dispatchLiveMemo = null;
/** dispatchInFlight(), read once per process; a read error counts as in flight (keeps refs live). */
function dispatchInFlightOnce() {
  if (dispatchLiveMemo === null) {
    try { dispatchLiveMemo = dispatchInFlight(); } catch { dispatchLiveMemo = true; }
  }
  return dispatchLiveMemo;
}

/** When the ref was last pushed (repository activity API), or null when it can't be read. */
function lastPushAt(ref) {
  try {
    const acts = gh([`repos/${repo}/activity?ref=${encodeURIComponent(`refs/heads/${ref}`)}&per_page=1`]);
    const at = Array.isArray(acts) && acts[0] && acts[0].timestamp;
    return Number.isFinite(Date.parse(at)) ? at : null;
  } catch {
    return null;
  }
}

/** A dispatched Land run lists under main, not its ref, so while one is in flight a ref's state is unknowable. */
function dispatchInFlight() {
  const runs = gh([`repos/${repo}/actions/workflows/land.yml/runs?event=workflow_dispatch&per_page=20`]).workflow_runs || [];
  return runs.some((r) => r.status !== 'completed');
}

function flagValue(name) {
  const i = process.argv.indexOf(name);
  if (i >= 0 && i + 1 < process.argv.length) return process.argv[i + 1];
  return (process.argv.find((a) => a.startsWith(`${name}=`)) || '').slice(name.length + 1);
}

/** Fresh card + the land refs naming it -> stalled-session entry (or skip). */
async function stallEntry(linear, identifier, refs, nowMs, idleMs, local = false) {
  const { landRefCardNumber } = require('./lib/cloud-worker-pick.js');
  const { stalledSessionEntry } = require('./lib/stalled-session-sweep.js');
  const { issue } = await linear.graphql(ISSUE_QUERY, { id: identifier }, { timeoutMs: 15000, maxAttempts: 2 });
  if (!issue) return { issue: null, named: [], entry: { action: 'skip', reason: 'not-found' } };
  const n = Number(String(issue.identifier).split('-')[1]);
  const named = refs.filter((r) => landRefCardNumber(r.ref) === n).map((r) => ({ ref: r.ref, ...landRefState(r, nowMs) }));
  return { issue, named, entry: stalledSessionEntry({ issue, comments: issue.comments.nodes, landRefs: named, nowMs, idleMs, local }) };
}

/** This machine's view of local sessions (BRO-7195): host names, live session ids, ps text, transcripts, ledger. */
function localSessionView() {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { readLiveSessionIds } = require('./lib/scratchpad-retention.js');
  const hostNames = [os.hostname()];
  try { hostNames.push(execFileSync(require('fs').existsSync('/usr/sbin/scutil') ? '/usr/sbin/scutil' : 'scutil', ['--get', 'LocalHostName'], { encoding: 'utf8', timeout: 5000 }).trim()); } catch { /* not macOS */ }
  let psText = '';
  try { psText = execFileSync('ps', ['-axo', 'args='], { encoding: 'utf8', timeout: 10000, maxBuffer: 32 * 1024 * 1024 }); } catch { psText = null; }
  const projects = path.join(os.homedir(), '.claude', 'projects');
  let projectDirs = [];
  try { projectDirs = fs.readdirSync(projects); } catch { /* none */ }
  const transcriptMtimeMs = (id) => {
    let newest = null;
    for (const d of projectDirs) {
      try { const m = fs.statSync(path.join(projects, d, `${id}.jsonl`)).mtimeMs; if (newest === null || m > newest) newest = m; } catch { /* absent */ }
    }
    return newest;
  };
  const ledgerRows = require('./lib/dispatch-ledger.js').readEntries();
  const lastLedgerMs = (card, id) => {
    let last = null;
    for (const r of ledgerRows) {
      if (r.taskId !== `linear:${card}` && String(r.sessionId || '').toLowerCase() !== String(id).toLowerCase()) continue;
      const t = Date.parse(r.ts);
      if (Number.isFinite(t) && (last === null || t > last)) last = t;
    }
    return last;
  };
  // readLiveSessionIds skips a torn row silently; one unreadable row could be the live session, so refuse.
  const registry = path.join(os.homedir(), '.claude', 'sessions');
  let registryComplete = true;
  const liveCwds = [];
  try {
    for (const n of fs.readdirSync(registry).filter((x) => x.endsWith('.json'))) {
      try {
        const row = JSON.parse(fs.readFileSync(path.join(registry, n), 'utf8'));
        if (typeof row.sessionId !== 'string') registryComplete = false;
        else if (row.cwd) { try { process.kill(row.pid, 0); liveCwds.push(String(row.cwd)); } catch (e) { if (e.code === 'EPERM') liveCwds.push(String(row.cwd)); } }
      } catch { registryComplete = false; }
    }
  } catch { registryComplete = false; }
  return { hostNames, liveIds: registryComplete ? readLiveSessionIds() : null, liveCwds, psText, transcriptMtimeMs, lastLedgerMs, ledgerRead: ledgerRows.length > 0 };
}

async function macStallSweep() {
  const linear = require('./lib/linear-client.js');
  const S = require('./lib/stalled-session-sweep.js');
  const { findReclaimCandidates } = require('./lib/linear-reclaim-abandoned.js');
  const idleMs = stallIdleMs();
  const nowMs = Date.now();
  const view = localSessionView();
  // Fail closed: without ps or the ledger, "not running" and "no recent dispatch" cannot be trusted.
  if (view.psText === null || !view.ledgerRead || !view.liveIds) {
    console.error(`mac-stall-sweep: cannot read ${view.psText === null ? 'ps' : !view.liveIds ? 'the session registry' : 'the dispatch ledger'}; nothing done`);
    console.log('[]');
    process.exitCode = 1;
    return;
  }
  const issues = await linear.listOpenIssuesWithDescriptions(undefined, { onlyStateTypes: ['started'] });
  const candidates = findReclaimCandidates(issues, { nowMs, idleMs }).filter((i) => i.state.name === 'In Progress');
  const refs = candidates.length ? landRefs() : [];
  const team = candidates.length ? (await linear.getTeam()).states.nodes : [];
  const stateId = (name) => { const s = team.find((x) => x.name === name); if (!s) throw new Error(`no "${name}" state`); return s.id; };
  const results = [];
  let requeues = 0;
  let landDispatchLive = null;
  for (const c of candidates) {
    const card = c.identifier;
    try {
      const { issue, named, entry } = await stallEntry(linear, card, refs, nowMs, idleMs, true);
      if (entry.action !== 'check-local') { results.push({ card, action: 'skip', reason: entry.reason }); continue; }
      const d = S.localStallAction({ entry, hostNames: view.hostNames, liveIds: view.liveIds, liveCwds: view.liveCwds, psText: view.psText,
        transcriptMtimeMs: view.transcriptMtimeMs(entry.sessionId), lastLedgerMs: view.lastLedgerMs(card, entry.sessionId), nowMs, idleMs });
      if (d.action === 'skip') { results.push({ card, action: 'skip', sessionId: entry.sessionId, reason: d.reason }); continue; }
      if (named.length) {
        if (landDispatchLive === null) landDispatchLive = dispatchInFlight();
        if (landDispatchLive) { results.push({ card, action: 'skip', reason: 'land ref with a dispatched Land run in flight' }); continue; }
      }
      if (requeues >= S.MAX_REQUEUES_PER_RUN) { results.push({ card, action: 'skip', reason: 'requeue cap for this run' }); continue; }
      requeues += 1;
      if (!dry) {
        // Re-read right before writing: the hourly reclaim or a dispatcher may have moved or re-claimed it.
        const fresh = await stallEntry(linear, card, refs, Date.now(), idleMs, true);
        if (fresh.entry.action !== 'check-local' || fresh.entry.sessionId !== entry.sessionId) {
          results.push({ card, action: 'skip', reason: `changed before the write (${fresh.entry.reason || 'new claim'})` });
          continue;
        }
        // Move first, then comment: the comment carries the reclaim marker (same order as main()).
        await linear.updateIssue(issue.id, { stateId: stateId(entry.requeueTo) });
        await linear.createComment(issue.id, S.buildStallRequeueComment(entry, d.reason, nowMs));
      }
      results.push({ card, action: 'requeue', to: entry.requeueTo, sessionId: entry.sessionId, idleHours: entry.idleHours, reason: d.reason });
    } catch (err) {
      results.push({ card, action: 'error', reason: String(err.message).split('\n')[0] });
    }
  }
  if (results.some((r) => r.action === 'error')) process.exitCode = 1;
  const tally = {};
  for (const r of results) tally[r.action] = (tally[r.action] || 0) + 1;
  console.error(`mac-stall-sweep: ${candidates.length} In Progress cards idle ${Math.round(idleMs / 3600000)}h+; ${JSON.stringify(tally)}${dry ? ' (dry-run: nothing written)' : ''}`);
  console.log(JSON.stringify(results, null, 1));
}

/** Latest land.yml run per land/ ref, as {runId, conclusion, url}; null when unreadable. */
function latestLandRun(ref) {
  try {
    const run = (gh([`repos/${repo}/actions/workflows/land.yml/runs?branch=${encodeURIComponent(ref)}&per_page=1`]).workflow_runs || [])[0];
    return run ? { runId: run.id, conclusion: run.conclusion, url: run.html_url } : null;
  } catch { return null; }
}

/** Main commits since a date, paginated once (newest first; 10 pages = 1000 commits): land.yml deletes the ref on success, so a landed card shows no ref. null when unreadable. */
function mainCommits(sinceIso) {
  const out = [];
  try {
    for (let page = 1; page <= 10; page += 1) {
      const rows = gh([`repos/${repo}/commits?since=${encodeURIComponent(sinceIso)}&per_page=100&page=${page}`]);
      out.push(...rows.map((c) => ({ at: Date.parse(c.commit && c.commit.committer && c.commit.committer.date), msg: String(c.commit && c.commit.message || '') })));
      if (rows.length < 100) return out;
    }
    return null; // more than 1000 commits since the window start: cannot prove nothing landed
  } catch { return null; }
}

async function silentDispatchSweep() {
  const linear = require('./lib/linear-client.js');
  const S = require('./lib/silent-dispatch-sweep.js');
  const { landRefCardNumber } = require('./lib/cloud-worker-pick.js');
  const requeue = process.argv.includes('--requeue');
  const nowMs = Date.now();
  const sinceIso = new Date(nowMs - 3 * 24 * 3600000).toISOString();
  const receipts = await linear.listRecentCommentsContaining({ sinceIso, text: '(headless)', max: 500 });
  const cards = new Set(receipts.filter((c) => /^Dispatched\b/.test(String(c.body).trim())).map((c) => c.issue.identifier));
  const refs = landRefs();
  const refCards = new Set(refs.map((r) => landRefCardNumber(r.ref)).filter((n) => n != null).map((n) => `BRO-${n}`));
  for (const c of refCards) cards.add(c);
  const team = (await linear.getTeam()).states.nodes;
  const stateId = (name) => { const st = team.find((x) => x.name === name); if (!st) throw new Error(`no "${name}" state`); return st.id; };
  const commits = mainCommits(sinceIso);
  const results = [];
  let requeues = 0;
  let landNotes = 0;
  for (const card of cards) {
    try {
      const { issue } = await linear.graphql(ISSUE_QUERY, { id: card }, { timeoutMs: 15000, maxAttempts: 2 });
      if (!issue || !issue.state || isTerminalStateType(issue.state.type)) { results.push({ card, action: 'skip', reason: 'closed' }); continue; }
      const comments = issue.comments.nodes;
      if (comments.length >= 250) { results.push({ card, action: 'skip', reason: 'comments-truncated' }); continue; }
      const n = Number(String(issue.identifier).split('-')[1]);
      const named = refs.filter((r) => landRefCardNumber(r.ref) === n);
      // 1. A failed Land run the card never mentions.
      const runs = named.map((r) => ({ ref: r.ref, ...(latestLandRun(r.ref) || {}) })).filter((r) => r.runId);
      const unseen = S.unseenFailedLandRuns({ runs, comments });
      if (unseen.length && landNotes < S.MAX_LAND_NOTES_PER_RUN) {
        landNotes += 1;
        if (!dry) await linear.createComment(issue.id, S.buildLandFailedComment(unseen));
        results.push({ card, action: 'land-failed-note', runs: unseen.map((u) => u.runId) });
      }
      // 2. A headless dispatch that went silent.
      const acts = named.map((r) => Date.parse(lastActivityAt(r)));
      const pushUnknown = acts.some((t) => !Number.isFinite(t));
      const lastPushMs = acts.filter(Number.isFinite).length ? Math.max(...acts.filter(Number.isFinite)) : null;
      const disp = comments.filter((c) => /^Dispatched\b.*\(headless\)\s*$/.test(String(c.body).trim())).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
      let landedSince = false;
      if (disp && nowMs - Date.parse(disp.createdAt) >= S.DISPATCH_SILENT_MS) {
        if (commits === null) { results.push({ card, action: 'skip', reason: 'main commits unreadable' }); continue; }
        const idRe = new RegExp(`\\b${issue.identifier}\\b`);
        landedSince = commits.some((c) => c.at >= Date.parse(disp.createdAt) && idRe.test(c.msg));
      }
      const d = S.silentDispatchDecision({ issue, comments, lastPushMs, pushUnknown, landedSince, requeueEnabled: requeue, nowMs });
      if (d.action === 'skip') { if (d.reason !== 'no-headless-dispatch') results.push({ card, action: 'skip', reason: d.reason }); continue; }
      if (d.action !== 'flag') {
        if (requeues >= S.MAX_REQUEUES_PER_RUN) { results.push({ card, action: 'skip', reason: 'requeue cap for this run' }); continue; }
        requeues += 1;
        if (!dry) {
          // Move first, then comment: the comment carries the reclaim marker (same order as main()).
          await linear.updateIssue(issue.id, { stateId: stateId(d.action === 'backlog' ? 'Backlog' : 'Todo') });
          await linear.createComment(issue.id, S.buildSilentRequeueComment(d, nowMs));
        }
      } else if (!dry) {
        await linear.createComment(issue.id, S.buildSilentDispatchComment(d, nowMs));
      }
      results.push({ card, action: d.action, silentHours: d.silentHours, was: d.priorState });
    } catch (err) {
      results.push({ card, action: 'error', reason: String(err.message).split('\n')[0] });
    }
  }
  const tally = {};
  for (const r of results) tally[r.action] = (tally[r.action] || 0) + 1;
  console.error(`silent-dispatch-sweep: ${cards.size} cards checked; ${JSON.stringify(tally)}${dry ? ' (dry-run: nothing written)' : ''}${requeue ? '' : ' (flag only: pass --requeue to move cards)'}`);
  console.log(JSON.stringify(results, null, 1));
  if (results.some((r) => r.action === 'error')) process.exitCode = 1;
}

function stallIdleMs() {
  const { STALL_IDLE_MS } = require('./lib/stalled-session-sweep.js');
  const hours = Number(flagValue('--threshold-hours'));
  return Number.isFinite(hours) && hours > 0 ? hours * 3600000 : STALL_IDLE_MS;
}

async function stalledList() {
  const linear = require('./lib/linear-client.js');
  const { findReclaimCandidates } = require('./lib/linear-reclaim-abandoned.js');
  const idleMs = stallIdleMs();
  const nowMs = Date.now();
  const issues = await linear.listOpenIssuesWithDescriptions(undefined, { onlyStateTypes: ['started'] });
  const candidates = findReclaimCandidates(issues, { nowMs, idleMs }).filter((i) => i.state.name === 'In Progress');
  const refs = candidates.length ? landRefs() : [];
  const out = [];
  const tally = {};
  for (const c of candidates) {
    try {
      const { entry } = await stallEntry(linear, c.identifier, refs, nowMs, idleMs);
      if (entry.action === 'check') out.push(entry);
      else tally[entry.reason] = (tally[entry.reason] || 0) + 1;
    } catch (err) {
      tally.error = (tally.error || 0) + 1;
      console.error(`${c.identifier}: could not read (${String(err.message).split('\n')[0]})`);
    }
  }
  console.error(`stalled-sessions: ${candidates.length} In Progress cards idle ${Math.round(idleMs / 3600000)}h+, ${out.length} held by a cloud session; skipped ${JSON.stringify(tally)}`);
  console.log(JSON.stringify(out, null, 1));
}

async function stallAct() {
  const fs = require('fs');
  const linear = require('./lib/linear-client.js');
  const S = require('./lib/stalled-session-sweep.js');
  const file = flagValue('--from-json');
  if (!file) { console.error(USAGE); process.exit(2); }
  const rows = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(rows)) throw new Error('--from-json must hold an array of {card, session|error}');
  const nowMs = Date.now();
  const refs = landRefs();
  const team = (await linear.getTeam()).states.nodes;
  const stateId = (name) => { const s = team.find((x) => x.name === name); if (!s) throw new Error(`no "${name}" state`); return s.id; };
  const results = [];
  const idleMs = stallIdleMs();
  let landDispatchLive = null;
  let nudges = 0;
  let requeues = 0;
  for (const row of rows) {
    const card = row && row.card;
    try {
      // Re-read: the session may have woken (or someone closed the card) since the list.
      const { issue, named, entry } = await stallEntry(linear, card, refs, nowMs, idleMs);
      if (entry.action !== 'check') { results.push({ card, action: 'skip', reason: entry.reason }); continue; }
      if (!row.sessionId) { results.push({ card, action: 'skip', reason: 'row has no sessionId: copy it from the list output' }); continue; }
      if (row.sessionId !== entry.sessionId) { results.push({ card, action: 'skip', reason: 'claim changed since the list' }); continue; }
      // Same guard as main(): a dispatched Land run lists under main, so a card with a land ref may be landing now.
      if (named.length) {
        if (landDispatchLive === null) landDispatchLive = dispatchInFlight();
        if (landDispatchLive) { results.push({ card, action: 'skip', reason: 'land ref with a dispatched Land run in flight' }); continue; }
      }
      const d = S.stalledSessionAction({ entry, session: row.session, error: row.error, notFound: row.notFound, nowMs });
      if (d.action === 'nudge' && nudges >= S.MAX_NUDGES_PER_RUN) { results.push({ card, action: 'skip', reason: 'nudge cap for this firing' }); continue; }
      if (d.action === 'requeue' && requeues >= S.MAX_REQUEUES_PER_RUN) { results.push({ card, action: 'skip', reason: 'requeue cap for this firing' }); continue; }
      if (d.action === 'skip') { results.push({ card, action: 'skip', reason: d.reason }); continue; }
      if (d.action === 'requeue') {
        requeues += 1;
        if (!dry) {
          // Move first, then comment: the comment carries the reclaim marker (same order as main()).
          await linear.updateIssue(issue.id, { stateId: stateId(entry.requeueTo) });
          await linear.createComment(issue.id, S.buildStallRequeueComment(entry, d.reason, nowMs));
        }
        results.push({ card, action: 'requeue', to: entry.requeueTo, sessionId: entry.sessionId, idleHours: entry.idleHours, reason: d.reason });
        continue;
      }
      nudges += 1;
      if (!dry) await linear.createComment(issue.id, S.buildStallNudgeComment(entry, nowMs));
      results.push({ card, action: 'nudge', sessionId: entry.sessionId, idleHours: entry.idleHours, reason: d.reason, message: S.buildStallNudgeMessage(entry) });
    } catch (err) {
      results.push({ card, action: 'error', reason: String(err.message).split('\n')[0] });
    }
  }
  if (dry) console.error('dry-run: nothing written');
  console.log(JSON.stringify(results, null, 1));
}

// Unknown flags are refused: before BRO-7195 an unrecognised mode fell through to the ordinary 48h
// reclaim, so a reverted mode left on a launchd job would have moved every abandoned card.
const KNOWN_FLAGS = /^--(?:dry-run|max=\d+|stalled-sessions|stall-act|from-json(?:=.*)?|threshold-hours(?:=.*)?|mac-stall-sweep|silent-dispatch-sweep|requeue|help)$|^-h$/;
async function main() {
  const args = process.argv.slice(2);
  const unknown = args.filter((a, i) => a.startsWith('-') && !KNOWN_FLAGS.test(a) && !(i > 0 && /^--(?:from-json|threshold-hours)$/.test(args[i - 1])));
  if (unknown.length) { console.error(`unknown flag(s): ${unknown.join(' ')}\n${USAGE}`); process.exit(2); }
  if (process.argv.includes('--stalled-sessions') || process.argv.includes('--stall-act') || process.argv.includes('--mac-stall-sweep')) {
    if (/^(1|true)$/i.test(process.env.STALL_SWEEP_DISABLE || '')) { console.error('STALL_SWEEP_DISABLE set: stalled-session sweep disabled'); console.log('[]'); return; }
    if (!process.env.LINEAR_API_KEY) throw new Error('LINEAR_API_KEY not set');
    if (process.argv.includes('--mac-stall-sweep')) return macStallSweep();
    return process.argv.includes('--stall-act') ? stallAct() : stalledList();
  }
  if (process.argv.includes('--silent-dispatch-sweep')) {
    if (/^(1|true)$/i.test(process.env.SILENT_DISPATCH_SWEEP_DISABLE || '') || /^(1|true)$/i.test(process.env.LINEAR_RECLAIM_KILL_SWITCH || '')) { console.error('silent-dispatch sweep disabled by its kill switch'); console.log('[]'); return; }
    if (!process.env.LINEAR_API_KEY) throw new Error('LINEAR_API_KEY not set');
    return silentDispatchSweep();
  }
  if (/^(1|true)$/i.test(process.env.LINEAR_RECLAIM_KILL_SWITCH || '')) { console.log('LINEAR_RECLAIM_KILL_SWITCH set: reclaim disabled'); return; }
  if (!process.env.LINEAR_API_KEY) throw new Error('LINEAR_API_KEY not set');
  const linear = require('./lib/linear-client.js');
  const { landRefCardNumber } = require('./lib/cloud-worker-pick.js');
  const { findReclaimCandidates, reclaimDecision, buildReclaimComment, MAX_PER_RUN } = require('./lib/linear-reclaim-abandoned.js');

  const nowMs = Date.now();
  const issues = await linear.listOpenIssuesWithDescriptions(undefined, { onlyStateTypes: ['started'] });
  const started = issues.filter((i) => i.state && i.state.type === 'started').length;
  const maxMoves = Number(maxArg) || MAX_PER_RUN;
  const candidates = findReclaimCandidates(issues, { nowMs });
  console.log(`${issues.length} open cards, ${started} started, ${candidates.length} idle past the reclaim window`);
  if (!candidates.length) return;

  const refs = landRefs();
  const landDispatchLive = dispatchInFlight();
  let stateIds;
  const stateId = async (name) => {
    if (!stateIds) stateIds = new Map((await linear.getTeam()).states.nodes.map((s) => [s.name, s.id]));
    const id = stateIds.get(name);
    if (!id) throw new Error(`Linear team has no "${name}" state`);
    return id;
  };

  const tally = {};
  let moved = 0;
  for (const c of candidates) {
    if (moved >= maxMoves) { console.log(`move cap ${maxMoves} reached; the rest wait for the next pass`); break; }
    try {
      // Decide on a fresh read: a live session may have touched the card since the listing.
      const { issue } = await linear.graphql(ISSUE_QUERY, { id: c.identifier }, { timeoutMs: 15000, maxAttempts: 2 });
      if (!issue) { console.log(`${c.identifier}: not found`); continue; }
      const n = Number(String(issue.identifier).split('-')[1]);
      const namedRefs = refs.filter((r) => landRefCardNumber(r.ref) === n);
      if (namedRefs.length && landDispatchLive) { console.log(`${issue.identifier}: keep (land ref while a dispatched Land run is in flight)`); continue; }
      const named = namedRefs.map((r) => ({ ref: r.ref, ...landRefState(r, nowMs) }));
      const d = reclaimDecision({ issue, comments: issue.comments.nodes, landRefs: named, nowMs });
      const tallyKey = d.action === 'skip' ? `skip:${d.reason}` : (d.staleBlocked ? 'backlog:stale-blocked' : d.action);
      tally[tallyKey] = (tally[tallyKey] || 0) + 1;
      if (d.action === 'skip') { console.log(`${issue.identifier}: keep (${d.reason})`); continue; }
      const target = d.action === 'backlog' ? 'Backlog' : 'Todo';
      moved += 1;
      if (dry) { console.log(`dry-run: would move ${issue.identifier} (${d.idleHours}h idle, ${d.reclaims} prior reclaims${d.staleBlocked ? ', stale blocked report' : ''}) to ${target}: ${issue.title.slice(0, 80)}`); continue; }
      // Move first, then comment: the comment carries the reclaim marker, so a
      // failed move after a posted comment would count a reclaim that never happened.
      await linear.updateIssue(issue.id, { stateId: await stateId(target) });
      await linear.createComment(issue.id, buildReclaimComment(d, nowMs));
      console.log(`${issue.identifier}: reclaimed to ${target} (${d.idleHours}h idle, was ${issue.state.name}): ${issue.title.slice(0, 80)}`);
    } catch (err) {
      console.log(`::warning::${c.identifier}: could not reclaim (${String(err.message).split('\n')[0]}); the next pass retries`);
      tally.error = (tally.error || 0) + 1;
    }
  }
  console.log(`summary: ${JSON.stringify(tally)}`);
  // Every attempt failed (state missing, Linear refusing writes): fail the job so notify-failure fires.
  if (tally.error && !tally.todo && !tally.backlog && !tally['backlog:stale-blocked']) process.exitCode = 1;
}

main().catch((err) => {
  console.error(`[linear-reclaim-abandoned] ${err && err.message ? err.message : err}`);
  process.exit(1);
});
