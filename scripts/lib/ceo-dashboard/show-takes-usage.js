'use strict';

// Owner dashboard only. The shared usage digest is printed in public CI.
// Never send these records there, or add a usage estimate to cash receipts.
const fs = require('node:fs');
const path = require('node:path');
const { addDays, nyDay } = require('./dates');

const count = n => Number.isSafeInteger(n) && n >= 0;
const sum = (rows, field) => rows.reduce((n, r) => n + r[field], 0);
const utc = s => typeof s === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(s)
  && Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0, 19) === s.slice(0, 19);

function validRun(run, key) {
  if (!run || typeof run.run !== 'string' || typeof run.attempt !== 'string' ||
      key !== run.run + '-' + run.attempt || run.complete !== true ||
      (run.stop !== undefined && run.stop !== 'finished') || (run.inFlight !== undefined && run.inFlight !== 0) ||
      typeof run.model !== 'string' || !run.model.trim() || !utc(run.recordedAt) ||
      !['regular', 'observe', 'reuse'].includes(run.mode)) return false;
  const { usage, decisions, made, failed } = run;
  if (!usage || ![made, failed, usage.calls, usage.metered, usage.inTok, usage.outTok].every(count)) return false;
  if (!['critic', 'audience'].every(kind => {
    const row = decisions?.[kind];
    return row && count(row.matched) && count(row.skipped) &&
      (run.mode !== 'regular' || row.matched === 0) &&
      row.skipped === (run.mode === 'reuse' ? row.matched : 0);
  })) return false;
  return run.mode === 'reuse' || decisions.critic.matched + decisions.audience.matched <= made + failed;
}

// The manifest records what we asked for. The meter may see the dated
// snapshot returned by the provider. Never match two different snapshots.
function sameModel(requested, resolved) {
  if (resolved === requested) return true;
  if (typeof resolved !== 'string' || !resolved.startsWith(requested + '-') ||
      /-\d{4}-\d\d-\d\d$/.test(requested)) return false;
  return utc(resolved.slice(requested.length + 1) + 'T00:00:00Z');
}

// An interruption can leave an incomplete counter, a partial meter, or just
// one file. Verify the counts and both token totals before pricing a run.
function costFor(run, rows) {
  const u = run.usage;
  if (run.unmeteredAttempts !== 0 || u.calls !== u.metered || u.calls < run.made) return null;
  // The job is bounded to 20 minutes. Its asynchronous cloned response
  // can finish metering just after the manifest is written on exit.
  const end = Date.parse(run.recordedAt);
  if (!rows.every(r => r && r.runId === run.run && r.script === 'scripts/generate-show-takes.js' &&
      sameModel(run.model, r.model) && utc(r.ts) &&
      Date.parse(r.ts) <= end + 30000 && end - Date.parse(r.ts) <= 20 * 60000 &&
      r.kind === 'api' && r.provider === 'openai' && count(r.calls) && r.calls > 0 &&
      r.unknownCalls === 0 && count(r.inputTokens) && count(r.outputTokens) &&
      Number.isFinite(r.costUsd) && r.costUsd >= 0)) return null;
  if (sum(rows, 'calls') !== u.calls || sum(rows, 'inputTokens') !== u.inTok ||
      sum(rows, 'outputTokens') !== u.outTok) return null;
  const cost = sum(rows, 'costUsd');
  return Number.isFinite(cost) ? cost : null;
}

function read(file) {
  const info = fs.lstatSync(file);
  if (!info.isFile() || info.size > 512 * 1024) throw new Error('invalid usage file');
  return fs.readFileSync(file, 'utf8');
}

function readTakesUsage(dataDir, to) {
  if (typeof to !== 'string' || !utc(to + 'T00:00:00Z')) return null;
  const root = path.join(dataDir, 'analytics', 'show-takes');
  const from = addDays(to, -6);
  const result = { from, to, jobs: 0, priced: 0, calls: 0, made: 0, matched: 0, skipped: 0, failed: 0, gaps: 0, usd: null };
  let cost = 0;
  const days = new Set();
  const files = new Map();
  try {
    if (!fs.existsSync(root)) return null;
    if (!fs.lstatSync(path.dirname(root)).isDirectory()) throw new Error('invalid analytics directory');
    if (!fs.lstatSync(root).isDirectory()) throw new Error('invalid usage directory');
    // One job can start before UTC month-end and finish just after it.
    for (const month of new Set([from.slice(0, 7), to.slice(0, 7), addDays(to, 1).slice(0, 7)])) {
      const dir = path.join(root, month);
      if (!fs.existsSync(dir)) continue;
      if (!fs.lstatSync(dir).isDirectory()) throw new Error('invalid month directory');
      for (const name of fs.readdirSync(dir)) {
        const match = /^(\d+-\d+)\.(jsonl?)$/.exec(name);
        if (!match) continue;
        const [, key, ext] = match;
        const pair = files.get(key) || {};
        if (pair[ext]) pair.duplicate = true;
        pair[ext] = path.join(dir, name);
        files.set(key, pair);
      }
    }
    for (const [key, pair] of files) {
      try {
        const run = pair.json ? JSON.parse(read(pair.json)) : null;
        const rows = pair.jsonl ? read(pair.jsonl).split('\n').filter(Boolean).map(s => JSON.parse(s)) : [];
        const at = run?.recordedAt || rows[0]?.ts;
        if (!utc(at)) throw new Error('invalid usage date');
        const day = nyDay(at);
        if (day < from || day > to) continue;
        if (pair.duplicate || !validRun(run, key)) { result.gaps++; continue; }
        const value = costFor(run, rows);
        if (value === null) { result.gaps++; continue; }
        days.add(day);
        result.jobs++;
        result.made += run.made;
        result.failed += run.failed;
        result.calls += run.usage.calls;
        for (const d of [run.decisions.critic, run.decisions.audience]) {
          result.matched += d.matched - d.skipped;
          result.skipped += d.skipped;
        }
        result.priced++;
        cost += value;
      } catch { result.gaps++; }
    }
  } catch { result.gaps++; }
  // Empty folders are not proof of a free week.
  if (!result.jobs && !result.gaps) return null;
  result.days = days.size;
  if (result.priced) result.usd = +cost.toFixed(6);
  return result;
}

module.exports = { readTakesUsage };
