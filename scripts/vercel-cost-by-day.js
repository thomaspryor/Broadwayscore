#!/usr/bin/env node
/**
 * vercel-cost-by-day.js (BRO-8281)
 *
 * Daily Vercel cost per service plus READY/CANCELED/ERROR production deploys
 * per day, so a cost recheck compares like with like instead of reading the
 * monthly invoice (which mixes press-night weeks, threshold partial invoices
 * and the included allowance).
 *
 * Source: GET /v1/billing/charges (FOCUS JSONL, one row per service per day)
 * and GET /v6/deployments?target=production. /v1/usage rejects every date
 * format and /v1/invoices/upcoming goes stale mid-cycle, so this is the one
 * live per-day source.
 *
 * Caveat printed in the output: the Pro plan's included allowances (e.g. CDN
 * requests) are used up at the start of each billing period, so a service can
 * read 0.00 for the first days of a period without its usage having dropped.
 * Compare ConsumedQuantity (printed with --qty) across a period boundary.
 *
 * Usage:
 *   node scripts/vercel-cost-by-day.js [--days=21] [--qty] [--json]
 * Needs VERCEL_TOKEN (read from .env if not exported).
 */
'use strict';

const TEAM = process.env.VERCEL_TEAM_ID || 'team_zvgatcxkXdPbfhtHQMOnjpXo';

function parseArgs(argv) {
  const out = { days: 21, qty: false, json: false };
  for (const a of argv) {
    if (a.startsWith('--days=')) out.days = Math.max(1, parseInt(a.slice(7), 10) || 21);
    else if (a === '--qty') out.qty = true;
    else if (a === '--json') out.json = true;
    else if (a === '--help' || a === '-h') out.help = true;
  }
  return out;
}

/** Group FOCUS charge rows into { day: { service: {cost, qty} } }. Pure. */
function aggregateCharges(rows) {
  const byDay = {};
  for (const r of rows) {
    if (!r || !r.ChargePeriodStart || !r.ServiceName) continue;
    const day = String(r.ChargePeriodStart).slice(0, 10);
    const svc = r.ServiceName;
    byDay[day] = byDay[day] || {};
    const cell = (byDay[day][svc] = byDay[day][svc] || { cost: 0, qty: 0 });
    cell.cost += Number(r.BilledCost) || 0;
    cell.qty += Number(r.ConsumedQuantity) || 0;
  }
  return byDay;
}

/** Hour (UTC) at which Vercel's billing day starts, from the charge rows
 *  (08 under PST, 07 under PDT). Defaults to 8. Pure. */
function billingDayOffsetHours(rows) {
  for (const r of rows || []) {
    const m = r && /T(\d{2}):/.exec(String(r.ChargePeriodStart || ''));
    if (m) return Number(m[1]);
  }
  return 8;
}

/** Count deployments per billing day per state. A billing day labelled D runs
 *  from D at offsetHours UTC to D+1 at offsetHours UTC, the same window as the
 *  charge row labelled D, so cost and deploys line up on one row. Pure. */
function aggregateDeploys(deployments, sinceMs, offsetHours = 0) {
  const byDay = {};
  for (const d of deployments) {
    if (!d || typeof d.createdAt !== 'number' || d.createdAt < sinceMs) continue;
    const day = new Date(d.createdAt - offsetHours * 3600e3).toISOString().slice(0, 10);
    byDay[day] = byDay[day] || {};
    byDay[day][d.state] = (byDay[day][d.state] || 0) + 1;
  }
  return byDay;
}

/** Top-N services by total cost across all days. Pure. */
function topServices(byDay, n = 8) {
  const tot = {};
  for (const svcs of Object.values(byDay)) {
    for (const [s, c] of Object.entries(svcs)) tot[s] = (tot[s] || 0) + c.cost;
  }
  return Object.entries(tot).sort((a, b) => b[1] - a[1]).slice(0, n).map(([s]) => s);
}

async function vercelGet(path, token) {
  const sep = path.includes('?') ? '&' : '?';
  const res = await fetch(`https://api.vercel.com${path}${sep}teamId=${TEAM}`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(90000),
  });
  if (!res.ok) throw new Error(`${path} -> HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res;
}

async function fetchCharges(token, fromIso, toIso) {
  const res = await vercelGet(`/v1/billing/charges?from=${fromIso}&to=${toIso}`, token);
  const text = await res.text();
  return text.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
}

async function fetchProdDeploys(token, sinceMs) {
  const all = [];
  let until = Date.now();
  const MAX_PAGES = 300;
  let page = 0;
  for (; page < MAX_PAGES && until > sinceMs; page++) {
    const res = await vercelGet(`/v6/deployments?limit=100&target=production&until=${until}`, token);
    const j = await res.json();
    const ds = j.deployments || [];
    if (!ds.length) break;
    all.push(...ds);
    until = ds[ds.length - 1].createdAt - 1;
  }
  if (page >= MAX_PAGES && until > sinceMs) {
    console.error(`WARNING: stopped at ${MAX_PAGES} deploy pages; counts before ${new Date(until).toISOString()} are incomplete. Use a smaller --days.`);
  }
  return all;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('Usage: node scripts/vercel-cost-by-day.js [--days=21] [--qty] [--json]');
    return 0;
  }
  require('./lib/load-env').loadEnv();
  const token = process.env.VERCEL_TOKEN;
  if (!token) {
    console.error('VERCEL_TOKEN not set');
    return 2;
  }
  // Whole billing days only: probe the offset from a 2-day sample, then align
  // both ends of the window to it so no first/last row is partial.
  const now = Date.now();
  const probe = await fetchCharges(token, new Date(now - 3 * 864e5).toISOString(), new Date(now - 864e5).toISOString());
  const off = billingDayOffsetHours(probe);
  const today = new Date(now - off * 3600e3);
  const to = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate(), off));
  const from = new Date(to.getTime() - args.days * 864e5);
  const [rows, deploysAll] = await Promise.all([
    fetchCharges(token, from.toISOString(), to.toISOString()),
    fetchProdDeploys(token, from.getTime()),
  ]);
  const deploys = deploysAll.filter((d) => d.createdAt < to.getTime());
  const cost = aggregateCharges(rows);
  const dep = aggregateDeploys(deploys, from.getTime(), billingDayOffsetHours(rows));
  if (args.json) {
    console.log(JSON.stringify({ from: from.toISOString(), to: to.toISOString(), cost, deploys: dep }, null, 2));
    return 0;
  }
  const svcs = topServices(cost);
  const days = [...new Set([...Object.keys(cost), ...Object.keys(dep)])].sort();
  const head = ['day       ', ' total', 'ready', 'cancl', 'error', ...svcs.map((s) => s.slice(0, 12).padStart(12))];
  console.log(head.join(' '));
  for (const d of days) {
    const c = cost[d] || {};
    const total = Object.values(c).reduce((a, x) => a + x.cost, 0);
    const k = dep[d] || {};
    const cells = svcs.map((s) => {
      const x = c[s];
      if (!x) return '-'.padStart(12);
      return (args.qty ? `${x.cost.toFixed(2)}/${Math.round(x.qty)}` : x.cost.toFixed(2)).padStart(12);
    });
    console.log([d, (cost[d] ? total.toFixed(2) : 'n/a').padStart(6), String(k.READY || 0).padStart(5), String(k.CANCELED || 0).padStart(5), String(k.ERROR || 0).padStart(5), ...cells].join(' '));
  }
  console.log(`\nDays run ${String(off).padStart(2, '0')}:00Z to ${String(off).padStart(2, '0')}:00Z (Vercel billing day); deploys use the same window.`);
  console.log('Note: 0.00 early in a billing period (21st) can be the included allowance, not lower usage; use --qty.');
  return 0;
}

module.exports = { aggregateCharges, aggregateDeploys, billingDayOffsetHours, topServices, parseArgs };

if (require.main === module) {
  main().then((c) => process.exit(c), (e) => { console.error(e.message); process.exit(1); });
}
