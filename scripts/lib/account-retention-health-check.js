#!/usr/bin/env node
'use strict';

// Read a private JSON export, never write it. Example:
// node scripts/lib/account-retention-health-check.js /private/account-export.json 2026-12-10
// Input: {accounts:[{id,created_at}], events:[{timestamp,event,properties:{user_id,source,context,is_new_user}}]}
// Supply only real accounts (exclude test/owner/unfinished accounts before export).
// Dates and observation windows use UTC calendar days, inclusive of asOf.
const fs = require('node:fs');
const DAY = 86400000;
function day(value) {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new Error(`Invalid date: ${value}`);
  return Math.floor(ms / DAY);
}
function label(n) { return new Date(n * DAY).toISOString().slice(0, 10); }
function ratio(n, d) { return d ? n / d : null; }

function analyze({ accounts, events }, asOf) {
  if (!Array.isArray(accounts) || !Array.isArray(events)) throw new Error('Expected accounts and events arrays');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf || '') || label(day(asOf)) !== asOf) throw new Error('asOf must be a valid UTC date (YYYY-MM-DD)');
  const end = day(asOf);
  const users = new Map();
  for (const a of accounts) {
    if (!a.id || users.has(a.id)) throw new Error('Accounts must have unique IDs');
    const created = day(a.created_at);
    if (created <= end) users.set(a.id, { created, days: new Set(), source: null, sourceTime: Infinity });
  }
  for (const e of events) {
    const p = e.properties || {};
    const user = users.get(p.user_id);
    if (!user) continue;
    const d = day(e.timestamp);
    if (d < user.created || d > end) continue;
    user.days.add(d);
    if (e.event === 'sign_in_completed' && String(p.is_new_user) === 'true' && Date.parse(e.timestamp) < user.sourceTime) {
      user.source = p.context || p.source || null;
      user.sourceTime = Date.parse(e.timestamp);
    }
  }
  const cohorts = new Map(), monthly = new Map(), sources = new Map();
  const behavior = { neverReturned: 0, returned: 0, active3PlusDays: 0 };
  const active = [new Set(), new Set(), new Set()];
  for (const [id, u] of users) {
    const month = label(u.created).slice(0, 7);
    if (!cohorts.has(month)) cohorts.set(month, { cohort: month, accounts: 0, day1: { eligible: 0, returned: 0 }, within7: { eligible: 0, returned: 0 }, days28to34: { eligible: 0, returned: 0 } });
    const c = cohorts.get(month); c.accounts++;
    for (const [key, from, to] of [['day1', 1, 1], ['within7', 1, 7], ['days28to34', 28, 34]]) {
      if (u.created + to <= end) { c[key].eligible++; if ([...u.days].some(d => d >= u.created + from && d <= u.created + to)) c[key].returned++; }
    }
    const returned = [...u.days].some(d => d > u.created);
    behavior[returned ? 'returned' : 'neverReturned']++;
    if (u.days.size >= 3) behavior.active3PlusDays++;
    const src = u.source || 'unknown';
    if (!sources.has(src)) sources.set(src, { source: src, accounts: 0, returned: 0 });
    sources.get(src).accounts++; if (returned) sources.get(src).returned++;
    for (const d of u.days) {
      const m = label(d).slice(0, 7);
      if (!monthly.has(m)) monthly.set(m, { month: m, activeAccounts: 0, activeDays: 0 });
    }
    const perMonth = new Map();
    for (const d of u.days) { const m = label(d).slice(0, 7); perMonth.set(m, (perMonth.get(m) || 0) + 1); }
    for (const [m, count] of perMonth) { monthly.get(m).activeAccounts++; monthly.get(m).activeDays += count; }
    for (const [i, span] of [1, 7, 30].entries()) if ([...u.days].some(d => d > end - span)) active[i].add(id);
  }
  return {
    asOf, accounts: users.size,
    definition: 'UTC calendar days; return excludes signup day; retention denominators require the full window; signed-in events only',
    cohorts: [...cohorts.values()].sort((a,b) => a.cohort.localeCompare(b.cohort)),
    activeDaysPerMonth: [...monthly.values()].sort((a,b) => a.month.localeCompare(b.month)).map(m => ({ ...m, averagePerActiveAccount: ratio(m.activeDays, m.activeAccounts) })),
    engagement: { dau: active[0].size, wau: active[1].size, mau: active[2].size, dauWau: ratio(active[0].size, active[1].size), dauMau: ratio(active[0].size, active[2].size), wauMau: ratio(active[1].size, active[2].size) },
    segments: { signupSource: [...sources.values()].sort((a,b) => a.source.localeCompare(b.source)), behavior },
  };
}
if (require.main === module) {
  try {
    if (process.argv.length !== 4) throw new Error('Usage: node scripts/lib/account-retention-health-check.js <private-export.json> <as-of YYYY-MM-DD>');
    console.log(JSON.stringify(analyze(JSON.parse(fs.readFileSync(process.argv[2], 'utf8')), process.argv[3]), null, 2));
  } catch (err) { console.error(err.message); process.exitCode = 1; }
}
module.exports = { analyze };
