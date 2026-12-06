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

const DEFAULT_TEAM = 'team_zvgatcxkXdPbfhtHQMOnjpXo';
const team = () => process.env.VERCEL_TEAM_ID || DEFAULT_TEAM;
// Vercel's billing day is a Los Angeles calendar day (00:00 PT, so 08:00Z in
// winter and 07:00Z in summer). Deploys are labelled the same way.
const BILLING_TZ = 'America/Los_Angeles';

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
    const t = Date.parse(r.ChargePeriodStart);
    if (!Number.isFinite(t)) continue;
    const day = billingDay(t);
    const svc = r.ServiceName;
    byDay[day] = byDay[day] || {};
    const cell = (byDay[day][svc] = byDay[day][svc] || { cost: 0, qty: 0 });
    cell.cost += Number(r.BilledCost) || 0;
    cell.qty += Number(r.ConsumedQuantity) || 0;
  }
  return byDay;
}

/** Billing-day label (YYYY-MM-DD, Los Angeles calendar day) for an instant.
 *  A charge row's ChargePeriodStart is LA midnight, so its own label is the
 *  same function of that instant. Pure. */
function billingDay(ms) {
  return new Date(ms).toLocaleDateString('en-CA', { timeZone: BILLING_TZ });
}

/** The n calendar-day labels before `label` (oldest first). Date arithmetic on
 *  the label itself, so DST's 23h/25h days cannot skip or repeat one. Pure. */
function previousDays(label, n) {
  const base = Date.parse(`${label}T12:00:00Z`);
  const out = [];
  for (let i = n; i >= 1; i--) out.push(new Date(base - i * 864e5).toISOString().slice(0, 10));
  return out;
}

/** Count deployments per billing day per state. Pure. */
function aggregateDeploys(deployments, sinceMs) {
  const byDay = {};
  for (const d of deployments) {
    if (!d || typeof d.createdAt !== 'number' || d.createdAt < sinceMs) continue;
    const day = billingDay(d.createdAt);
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
  const res = await fetch(`https://api.vercel.com${path}${sep}teamId=${team()}`, {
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
  let until = '';
  const MAX_PAGES = 400;
  let page = 0;
  let more = true;
  for (; page < MAX_PAGES && more; page++) {
    const res = await vercelGet(`/v6/deployments?limit=100&target=production&since=${sinceMs}${until}`, token);
    const j = await res.json();
    const ds = j.deployments || [];
    all.push(...ds);
    more = Boolean(j.pagination && j.pagination.next && ds.length);
    if (more) until = `&until=${j.pagination.next}`;
  }
  if (more) {
    throw new Error(`stopped at ${MAX_PAGES} deploy pages with more remaining; use a smaller --days`);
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
  // Whole billing days only: fetch one extra day of slack, then keep the
  // --days complete billing days before today's (still open) one.
  const now = Date.now();
  const from = new Date(now - (args.days + 2) * 864e5);
  const [rows, deploys] = await Promise.all([
    fetchCharges(token, from.toISOString(), new Date(now).toISOString()),
    fetchProdDeploys(token, from.getTime()),
  ]);
  const todayLabel = billingDay(now);
  const keep = new Set(previousDays(todayLabel, args.days));
  const pick = (o) => Object.fromEntries(Object.entries(o).filter(([d]) => keep.has(d)));
  const cost = pick(aggregateCharges(rows));
  const dep = pick(aggregateDeploys(deploys, from.getTime()));
  if (args.json) {
    console.log(JSON.stringify({ team: team(), days: [...keep].sort(), cost, deploys: dep }, null, 2));
    return 0;
  }
  const svcs = topServices(cost);
  const days = [...keep].sort();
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
  console.log(`\nTeam ${team()}. Days are Vercel billing days (Los Angeles calendar days); deploys use the same days.`);
  console.log('Note: deploy counts older than ~30 days are incomplete (Vercel deployment retention removes old and cancelled deploys).');
  console.log('Note: 0.00 early in a billing period (21st) can be the included allowance, not lower usage; use --qty.');
  return 0;
}

module.exports = { aggregateCharges, aggregateDeploys, billingDay, previousDays, topServices, parseArgs };

if (require.main === module) {
  const { exitFlushed } = require('./lib/exit-flushed');
  main().then((c) => exitFlushed(c), (e) => { console.error(e.message); exitFlushed(1); });
}
