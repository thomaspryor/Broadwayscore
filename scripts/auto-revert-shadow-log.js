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

/** PURE. Newest row per red sha across snapshots (later snapshots saw the confirm re-run). */
function mergeShadowLogs(logs) {
  const valid = (logs || []).filter((l) => l && l.schema === SCHEMA && Number.isFinite(Date.parse(l.generatedAt)));
  valid.sort((a, b) => Date.parse(a.generatedAt) - Date.parse(b.generatedAt));
  const bySha = new Map();
  for (const l of valid) for (const r of l.rows || []) if (r && r.redSha) bySha.set(r.redSha, { ...r, loggedAt: l.generatedAt });
  return { logs: valid, rows: [...bySha.values()].sort((a, b) => Date.parse(a.at) - Date.parse(b.at)) };
}

/**
 * PURE. Is the shadow window long and clean enough to consider arming?
 * daysCovered is the span between the first and last snapshot (conservative:
 * a snapshot's look-back is not counted). exitCode: 1 any would-be false revert
 * (a confirmed one, or the if-confirmed upper bound), 2 inconclusive (fewer than
 * minDays, an unread window, or a would-revert never seen resolved), 0 ok.
 */
function summarizeShadow(logs, { minDays = 14 } = {}) {
  const { logs: valid, rows } = mergeShadowLogs(logs);
  const firstAt = valid.length ? valid[0].generatedAt : null;
  const lastAt = valid.length ? valid[valid.length - 1].generatedAt : null;
  const daysCovered = valid.length ? (Date.parse(lastAt) - Date.parse(firstAt)) / DAY_MS : 0;
  const falseReverts = rows.filter((r) => r.outcome === 'false-revert');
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
    // A would-revert whose red had not cleared by its last snapshot: its outcome is unread,
    // so it could hide a false revert (cross-check: scripts/auto-revert-replay.js).
    unresolved: rows.filter((r) => r.wouldRevert && (!r.outcome || r.outcome === 'still-red')).length,
    falseRows: [...falseReverts, ...ifConfirmedFalse],
  };
  s.exitCode = s.falseReverts + s.ifConfirmedFalse > 0 ? 1 : (daysCovered < minDays || s.unknown + s.unresolved > 0) ? 2 : 0;
  return s;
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
    try { result = replay(recent, windowOf); } finally { windowOf.save(); }
    result.rows = result.rows.filter((r) => Date.parse(r.at) >= since);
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
}

if (require.main === module) main();

module.exports = { buildShadowLog, mergeShadowLogs, summarizeShadow, summaryMarkdown, utcDaysBetween, SCHEMA };
