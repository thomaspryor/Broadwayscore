#!/usr/bin/env node
/**
 * Rank Linear API spenders from the per-caller ledger (BRO-8845).
 *
 *   node scripts/linear-usage-report.js [--file=PATH ...] [--log=PATH ...] [--hours=N] [--json]
 *
 * Inputs: JSONL ledger rows (LINEAR_USAGE_LEDGER_FILE, default
 * .linear-usage-ledger.jsonl) and/or CI log text containing "[linear-ledger]"
 * summary lines. Output: callers ranked by requests, with requests/hour over
 * the window (rows' own timestamps; --hours overrides). Rows carry the
 * remaining-quota header, so the minimum seen is reported too.
 */
const fs = require('fs');
const { ledgerFile } = require('./lib/linear-usage-ledger.js');

function parseLedgerLines(text) {
  const rows = [];
  for (const line of String(text || '').split('\n')) {
    const t = line.trim();
    if (t.startsWith('{')) {
      try {
        const r = JSON.parse(t);
        if (r && r.caller && Number.isFinite(r.requests)) rows.push(r);
      } catch { /* skip torn row */ }
      continue;
    }
    const m = /\[linear-ledger\] caller=(\S.*?) requests=(\d+) 429s=(\d+) remaining=(\d+|n\/a)\/\S+(?: min=(\d+|n\/a))?/.exec(t);
    if (m) rows.push({ caller: m[1], requests: Number(m[2]), rateLimited: Number(m[3]), remainingMin: m[5] && m[5] !== 'n/a' ? Number(m[5]) : null });
  }
  return rows;
}

function aggregate(rows, { hours } = {}) {
  const by = new Map();
  let first = Infinity;
  let last = -Infinity;
  for (const r of rows) {
    const a = by.get(r.caller) || { caller: r.caller, requests: 0, runs: 0, rateLimited: 0, remainingMin: null, ops: {} };
    a.requests += r.requests;
    a.runs += 1;
    a.rateLimited += r.rateLimited || 0;
    if (Number.isFinite(r.remainingMin)) a.remainingMin = a.remainingMin === null ? r.remainingMin : Math.min(a.remainingMin, r.remainingMin);
    for (const [k, v] of Object.entries(r.ops || {})) a.ops[k] = (a.ops[k] || 0) + v;
    by.set(r.caller, a);
    const t = Date.parse(r.startedAt);
    if (Number.isFinite(t)) { first = Math.min(first, t); last = Math.max(last, t); }
  }
  const spanH = hours || (last > first ? Math.max((last - first) / 3.6e6, 1) : 1);
  const total = [...by.values()].reduce((n, a) => n + a.requests, 0);
  const ranked = [...by.values()]
    .sort((a, b) => b.requests - a.requests)
    .map((a) => ({ ...a, perHour: Math.round((a.requests / spanH) * 10) / 10, share: total ? Math.round((a.requests / total) * 1000) / 10 : 0 }));
  return { windowHours: Math.round(spanH * 10) / 10, total: Math.round(total * 10) / 10, perHour: Math.round((total / spanH) * 10) / 10, ranked };
}

/**
 * PURE. Busiest clock hour (UTC) and its request count (BRO-8846). A row's
 * requests are spread evenly over [startedAt, startedAt+durationMs], so a
 * 10-hour dashboard process does not land all its requests in its first hour.
 * Rows without a parseable startedAt (CI log lines) are left out.
 */
function hourlyBuckets(rows) {
  const by = new Map();
  for (const r of rows) {
    const start = Date.parse(r.startedAt);
    if (!Number.isFinite(start) || !(r.requests > 0)) continue;
    const dur = Math.max(Number(r.durationMs) || 0, 0);
    const end = start + dur;
    if (!dur) { const h = Math.floor(start / 3.6e6); by.set(h, (by.get(h) || 0) + r.requests); continue; }
    for (let h = Math.floor(start / 3.6e6); h * 3.6e6 < end; h++) {
      const overlap = Math.min(end, (h + 1) * 3.6e6) - Math.max(start, h * 3.6e6);
      if (overlap > 0) by.set(h, (by.get(h) || 0) + r.requests * (overlap / dur));
    }
  }
  return by;
}

function peakHour(rows) {
  let bestH = null;
  let bestN = -Infinity;
  for (const [h, n] of hourlyBuckets(rows)) if (n > bestN) { bestN = n; bestH = h; }
  return bestH === null ? null : { hour: new Date(bestH * 3.6e6).toISOString().slice(0, 13) + ':00Z', requests: Math.round(bestN) };
}

/**
 * PURE. Rows clipped to the last `hours` before nowMs: a row that ran across
 * the cutoff keeps only the share of its requests that fell inside (spread
 * evenly, as in hourlyBuckets). Rows without a timestamp are kept whole.
 */
function withinWindow(rows, hours, nowMs) {
  if (!hours) return rows;
  const cutoff = nowMs - hours * 3.6e6;
  const out = [];
  for (const r of rows) {
    const t = Date.parse(r.startedAt);
    if (!Number.isFinite(t)) { out.push(r); continue; }
    const dur = Math.max(Number(r.durationMs) || 0, 0);
    if (t + dur < cutoff) continue;
    if (t >= cutoff || !dur) { out.push(r); continue; }
    const share = (t + dur - cutoff) / dur;
    out.push({ ...r, startedAt: new Date(cutoff).toISOString(), durationMs: t + dur - cutoff, requests: Math.round(r.requests * share * 10) / 10 });
  }
  return out;
}

/** Runs per hour for one 5-field cron expression (the shapes this repo uses). Pure. */
function cronRunsPerHour(expr) {
  const [min, hour, , , dow] = String(expr).trim().split(/\s+/);
  const count = (f, max) => {
    if (f === '*') return max;
    const step = /^\*\/(\d+)$/.exec(f);
    if (step) return Math.ceil(max / Number(step[1]));
    return String(f).split(',').reduce((n, p) => n + (/^(\d+)-(\d+)$/.test(p) ? (Number(p.split('-')[1]) - Number(p.split('-')[0]) + 1) : 1), 0);
  };
  const perDay = count(min, 60) * count(hour, 24);
  const dayFrac = dow === '*' ? 1 : count(dow, 7) / 7;
  return (perDay * dayFrac) / 24;
}

/**
 * PURE. Flags as --name=value or --name value (BRO-8846: the card's own check
 * ran "--hours 24", which the old parser ignored, so it reported 73.8h). An
 * unknown flag or a bad --hours throws instead of being silently dropped.
 */
function parseArgs(argv) {
  const out = { files: [], logs: [], hours: undefined, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') { out.json = true; continue; }
    const m = /^--(file|log|hours)(?:=(.*))?$/.exec(a);
    if (!m) throw new Error(`unknown argument: ${a} (usage: [--file=PATH ...] [--log=PATH ...] [--hours=N] [--json])`);
    let v = m[2];
    if (v === undefined) {
      v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) throw new Error(`--${m[1]} needs a value`);
      i++;
    }
    if (m[1] === 'hours') {
      const n = Number(v);
      if (!(n > 0)) throw new Error(`--hours must be a positive number, got "${v}"`);
      out.hours = n;
    } else out[m[1] === 'file' ? 'files' : 'logs'].push(v);
  }
  return out;
}

function main(argv) {
  let args;
  try { args = parseArgs(argv); } catch (e) { console.error(e.message); process.exitCode = 2; return; }
  const { files, logs, hours } = args;
  if (!files.length && !logs.length) files.push(ledgerFile());
  const rows = [];
  for (const f of [...files, ...logs]) {
    try { rows.push(...parseLedgerLines(fs.readFileSync(f, 'utf8'))); } catch (e) { console.error(`cannot read ${f}: ${e.message}`); }
  }
  const windowRows = withinWindow(rows, hours, Date.now());
  const agg = aggregate(windowRows, { hours });
  agg.peak = peakHour(windowRows);
  agg.rateLimitedTotal = windowRows.reduce((n, r) => n + (r.rateLimited || 0), 0);
  if (args.json) return console.log(JSON.stringify(agg, null, 1));
  console.log(`Linear usage: ${agg.total} requests over ${agg.windowHours}h = ${agg.perHour}/hour (limit 2500/hour)`);
  console.log(agg.peak
    ? `Peak hour: ${agg.peak.hour} = ${agg.peak.requests} requests (limit 2500/hour; estimate: a long-running process's requests are spread evenly over its life); 429s in window: ${agg.rateLimitedTotal}`
    : `Peak hour: n/a (no timestamped rows); 429s in window: ${agg.rateLimitedTotal}`);
  for (const a of agg.ranked.slice(0, 10)) {
    console.log(`${String(a.perHour).padStart(7)}/h ${String(a.share).padStart(5)}%  runs=${a.runs} 429s=${a.rateLimited} min-remaining=${a.remainingMin ?? 'n/a'}  ${a.caller}`);
  }
}

if (require.main === module) main(process.argv.slice(2));
module.exports = { parseArgs, parseLedgerLines, aggregate, cronRunsPerHour, hourlyBuckets, peakHour, withinWindow };
