#!/usr/bin/env node
'use strict';
/**
 * auto-revert-shadow-log.js — BRO-7114 (Option A, log-only). Records what
 * scripts/lib/auto-revert.js WOULD have done for each recent green->red on main,
 * with the confirm re-run's result, as one JSON snapshot. main-infra-rerun.yml
 * runs it after each red Test Suite completion and uploads the file as the
 * `auto-revert-shadow` artifact. It never reverts, pushes or comments: zero
 * effect on the site or on commits. Arming is a separate decision that reads
 * these logs with scripts/auto-revert-shadow-report.js after 14 days.
 *
 *   node scripts/auto-revert-shadow-log.js [--hours 12] [--cache f.json] [--out f.json]
 *
 * Each snapshot re-reads the last --hours of runs, so a transition logged before
 * its confirm re-run finished is logged again, resolved, by a later run; the
 * report keeps the newest row per red sha. Kill switch: AUTO_REVERT_DISABLED=true.
 * Telemetry: always exits 0, a failure is printed as a ::warning::.
 */
const fs = require('fs');

const SCHEMA = 'auto-revert-shadow/v1';
const DAY_MS = 86400000;
// Snapshots come only from red completions; a longer silence between two of them
// could hide transitions nobody logged, so it makes the window inconclusive.
const MAX_GAP_HOURS = 36;
// Rows whose outcome is unknown: any of them could hide a false revert.
const UNRESOLVED_REASONS = new Set(['awaiting-confirm', 'window-unknown', 'unknown-predecessor']);
const UNRESOLVED_OUTCOMES = new Set([null, undefined, 'still-red', 'fix-window-unknown']);

// The replay's reason encodes the confirm re-run's result.
const CONFIRM_BY_REASON = { 'confirmed-breaking-landing': 'failure', 'not-confirmed': 'success', 'awaiting-confirm': null };

/** PURE. One snapshot from a replay() result. */
function buildShadowLog(result, { generatedAt, hours, runId = null }) {
  const rows = ((result && result.rows) || []).map((r) => ({
    redSha: r.redSha,
    greenSha: r.greenSha,
    at: r.at,
    reason: r.reason,
    wouldRevert: r.reason === 'confirmed-breaking-landing',
    candidate: r.candidate || null,
    confirm: Object.prototype.hasOwnProperty.call(CONFIRM_BY_REASON, r.reason) ? CONFIRM_BY_REASON[r.reason] : null,
    confirmVia: r.confirmVia || null,
    outcome: r.outcome || null,
    ifConfirmed: r.ifConfirmed || null,
    subject: r.subject || null,
  }));
  return { schema: SCHEMA, generatedAt, hours, runId, rows };
}

/**
 * PURE. The oldest code verdict in the bounded look-back is a red with no
 * predecessor read: the replay can't tell whether it was a green->red, so it
 * emits nothing. Return it as an explicit 'unknown-predecessor' row instead.
 * @param {Array} runs - test.yml runs ({ sha, time, conclusion, attempt }) in the buffer
 * @param {number} sinceMs - start of the look-back (rows before it are not logged)
 */
function unknownPredecessorRows(runs, sinceMs) {
  const first = new Map();
  for (const r of runs || []) {
    if (!['success', 'failure'].includes(r.conclusion)) continue;
    const e = first.get(r.sha);
    if (!e || r.attempt < e.attempt || (r.attempt === e.attempt && Date.parse(r.time) < Date.parse(e.time))) {
      first.set(r.sha, { sha: r.sha, time: e && Date.parse(e.time) < Date.parse(r.time) ? e.time : r.time, attempt: r.attempt, conclusion: r.conclusion });
    }
  }
  const oldest = [...first.values()].sort((a, b) => Date.parse(a.time) - Date.parse(b.time))[0];
  if (!oldest || oldest.conclusion !== 'failure' || Date.parse(oldest.time) < sinceMs) return [];
  return [{ redSha: oldest.sha.slice(0, 9), greenSha: null, at: oldest.time, reason: 'unknown-predecessor', confirmVia: 'none' }];
}

/**
 * PURE. Newest row per red sha across snapshots (later snapshots saw the confirm
 * re-run). An 'unknown-predecessor' row never overwrites a known one: a later
 * snapshot's look-back may simply no longer reach the green before it.
 * Entries that are not a valid snapshot are returned as `corrupt`, never dropped silently.
 */
function mergeShadowLogs(logs) {
  const isValid = (l) => l && l.schema === SCHEMA && Number.isFinite(Date.parse(l.generatedAt)) && Array.isArray(l.rows);
  const all = logs || [];
  const valid = all.filter(isValid);
  valid.sort((a, b) => Date.parse(a.generatedAt) - Date.parse(b.generatedAt));
  const bySha = new Map();
  for (const l of valid) {
    for (const r of l.rows) {
      if (!r || !r.redSha) continue;
      if (r.reason === 'unknown-predecessor' && bySha.has(r.redSha)) continue;
      bySha.set(r.redSha, { ...r, loggedAt: l.generatedAt });
    }
  }
  return { logs: valid, corrupt: all.length - valid.length, rows: [...bySha.values()].sort((a, b) => Date.parse(a.at) - Date.parse(b.at)) };
}

/** PURE. Gaps longer than maxGapHours between consecutive snapshots. */
function snapshotGaps(validLogs, maxGapHours = MAX_GAP_HOURS) {
  const gaps = [];
  for (let i = 1; i < validLogs.length; i++) {
    const h = (Date.parse(validLogs[i].generatedAt) - Date.parse(validLogs[i - 1].generatedAt)) / 3600000;
    if (h > maxGapHours) gaps.push({ from: validLogs[i - 1].generatedAt, to: validLogs[i].generatedAt, hours: Math.round(h) });
  }
  return gaps;
}

/** PURE. A row whose real outcome is not known (it could hide a false revert). */
function isUnresolved(r) {
  if (UNRESOLVED_REASONS.has(r.reason)) return true;
  if (r.wouldRevert && UNRESOLVED_OUTCOMES.has(r.outcome)) return true;
  return r.ifConfirmed === 'still-red' || r.ifConfirmed === 'fix-window-unknown' || r.outcome === 'fix-window-unknown';
}

/**
 * PURE. Is the shadow window long and clean enough to consider arming?
 * daysCovered is the span between the first and last snapshot (conservative:
 * a snapshot's look-back is not counted). exitCode: 1 any would-be false revert
 * (confirm re-run failed, red then cleared with only bot/docs commits), 2 inconclusive (fewer than
 * minDays, a gap over maxGapHours between snapshots, a corrupt snapshot, or any
 * unresolved row: awaiting confirm, unread window, unknown predecessor, still red), 0 ok.
 */
function summarizeShadow(logs, { minDays = 14, maxGapHours = MAX_GAP_HOURS } = {}) {
  const { logs: valid, rows, corrupt } = mergeShadowLogs(logs);
  const gaps = snapshotGaps(valid, maxGapHours);
  const firstAt = valid.length ? valid[0].generatedAt : null;
  const lastAt = valid.length ? valid[valid.length - 1].generatedAt : null;
  const daysCovered = valid.length ? (Date.parse(lastAt) - Date.parse(firstAt)) / DAY_MS : 0;
  // Only a would-revert whose confirm re-run really failed counts as false. An
  // ifConfirmed outcome sits on an awaiting-confirm row (logged right after the
  // confirm re-run started) and assumes that re-run failed; a flake would have
  // cleared, so it is unresolved (exit 2), never a false revert.
  const falseReverts = rows.filter((r) => r.wouldRevert && r.outcome === 'false-revert');
  const ifConfirmedFalse = rows.filter((r) => r.ifConfirmed === 'false-revert');
  const s = {
    snapshots: valid.length,
    firstAt, lastAt,
    daysCovered: Math.round(daysCovered * 10) / 10,
    transitions: rows.length,
    wouldRevert: rows.filter((r) => r.wouldRevert).length,
    trueBreakages: rows.filter((r) => r.outcome === 'true-breakage').length,
    otherFix: rows.filter((r) => r.outcome === 'other-fix').length,
    falseReverts: falseReverts.length,
    ifConfirmedFalse: ifConfirmedFalse.length,
    awaitingConfirm: rows.filter((r) => r.reason === 'awaiting-confirm').length,
    unknown: rows.filter((r) => r.reason === 'window-unknown' || r.outcome === 'fix-window-unknown').length,
    unknownPredecessor: rows.filter((r) => r.reason === 'unknown-predecessor').length,
    // Cross-check unresolved rows with scripts/auto-revert-replay.js.
    unresolved: rows.filter(isUnresolved).length,
    corrupt,
    gaps,
    falseRows: falseReverts,
  };
  const inconclusive = daysCovered < minDays || gaps.length > 0 || corrupt > 0 || s.unresolved > 0;
  s.exitCode = s.falseReverts > 0 ? 1 : inconclusive ? 2 : 0;
  return s;
}

/**
 * PURE. Bound the commit cache to the last `days`: keep commit-list pages whose
 * `since=` is recent, and per-commit file lists only for shas those pages hold.
 * Everything dropped is immutable history a later run can re-read.
 */
function pruneCommitCache(cache, nowMs, days = 14) {
  const cutoff = nowMs - days * DAY_MS;
  const out = {};
  const keepShas = new Set();
  for (const [k, v] of Object.entries(cache || {})) {
    const m = /[?&]since=([^&\s]+)/.exec(k);
    if (!m) continue;
    const t = Date.parse(decodeURIComponent(m[1]));
    if (!Number.isFinite(t) || t < cutoff) continue;
    out[k] = v;
    for (const c of Array.isArray(v) ? v : []) if (c && c.sha) keepShas.add(c.sha);
  }
  for (const [k, v] of Object.entries(cache || {})) {
    const m = /\/commits\/([0-9a-f]{40}) /.exec(k);
    if (m && keepShas.has(m[1])) out[k] = v;
  }
  return out;
}

/** PURE. UTC dates (YYYY-MM-DD) from fromMs to toMs inclusive. */
function utcDaysBetween(fromMs, toMs) {
  const out = [];
  for (let t = Date.parse(`${new Date(fromMs).toISOString().slice(0, 10)}T00:00:00Z`); t <= toMs; t += DAY_MS) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

function summaryMarkdown(log) {
  const lines = [`### Auto-revert shadow (BRO-7114, log-only, never reverts)`, '', `${log.rows.length} green->red transition(s) in the last ${log.hours} hour(s).`, ''];
  if (log.rows.length) {
    lines.push('| red | reason | confirm | candidate | outcome |', '|---|---|---|---|---|');
    for (const r of log.rows) lines.push(`| ${r.redSha} | ${r.reason} | ${r.confirm || '-'} | ${r.candidate || '-'} | ${r.outcome || (r.ifConfirmed ? `if:${r.ifConfirmed}` : '-')} |`);
  }
  return `${lines.join('\n')}\n`;
}

function arg(name, dflt) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
}

function main() {
  const { hasHelpFlag } = require('./lib/cli-help.js');
  if (hasHelpFlag(process.argv.slice(2))) {
    console.log('Usage: node scripts/auto-revert-shadow-log.js [--hours 12] [--cache commits-cache.json] [--out auto-revert-shadow.json]\nLog-only: records what auto-revert would have done. Always exits 0.');
    return;
  }
  if (process.env.AUTO_REVERT_DISABLED === 'true') { console.log('auto-revert-shadow: kill switch AUTO_REVERT_DISABLED=true, not logging'); return; }
  try {
    const { replay, makeWindowFetcher, ghRunsForDay } = require('./lib/auto-revert-replay.js');
    const hours = Number(arg('--hours', '12'));
    if (!Number.isFinite(hours) || hours <= 0 || hours > 72) {
      console.log(`::warning::auto-revert shadow log: bad --hours "${arg('--hours', '')}" (want 1-72), not logging`);
      return;
    }
    const now = Date.now();
    // Runs from (look-back + 6h buffer) ago, so the green before the oldest red in
    // the look-back is there. A full 2-day replay cost 600+ API calls uncached:
    // far too much for a step that runs on every red completion.
    const from = now - (hours + 6) * 3600000;
    const since = now - hours * 3600000;
    const runs = [];
    for (const day of utcDaysBetween(from, now)) runs.push(...ghRunsForDay(day));
    const recent = runs.filter((r) => Date.parse(r.time) >= from);
    const windowOf = makeWindowFetcher(undefined, undefined, { cachePath: arg('--cache', null) });
    let result;
    const cachePath = arg('--cache', null);
    try { result = replay(recent, windowOf); } finally { windowOf.save(); }
    if (cachePath && fs.existsSync(cachePath)) {
      try { fs.writeFileSync(cachePath, JSON.stringify(pruneCommitCache(JSON.parse(fs.readFileSync(cachePath, 'utf8')), now))); } catch { /* the cache is only a speed-up */ }
    }
    result.rows = [...unknownPredecessorRows(recent, since), ...result.rows.filter((r) => Date.parse(r.at) >= since)];
    const log = buildShadowLog(result, { generatedAt: new Date(now).toISOString(), hours, runId: process.env.GITHUB_RUN_ID || null });
    const out = arg('--out', 'auto-revert-shadow.json');
    fs.writeFileSync(out, `${JSON.stringify(log, null, 2)}\n`);
    const md = summaryMarkdown(log);
    console.log(md);
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
    console.log(`auto-revert-shadow: wrote ${log.rows.length} row(s) to ${out}`);
  } catch (e) {
    console.log(`::warning::auto-revert shadow log failed (telemetry only): ${String((e && e.message) || e).split('\n')[0].slice(0, 300)}`);
  }
  process.exitCode = 0;
}

if (require.main === module) main();

module.exports = { buildShadowLog, mergeShadowLogs, summarizeShadow, summaryMarkdown, utcDaysBetween, unknownPredecessorRows, snapshotGaps, isUnresolved, pruneCommitCache, SCHEMA, MAX_GAP_HOURS };
