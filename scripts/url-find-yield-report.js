#!/usr/bin/env node
'use strict';
/**
 * URL_FIND link-finding yield report (BRO-8631): paid SERP vs free methods, by
 * night and outlet, with index-down / paid-skipped / SERP-outage rows out of the
 * denominator. Read-only.
 *
 *   node scripts/url-find-yield-report.js [--ledger=PATH] [--days=14] [--since=ISO] [--json]
 *
 * Default ledger: the driver's own (ledgerPathDefault: GAP_RECOVERY_LEDGER_PATH,
 * else the Mac's live ~/.broadwayscore-state ledger, else the data/audit mirror).
 * Prints the --days window, plus a second section from --since (e.g. the
 * BRO-8542 landing, 2026-11-30T08:39:24Z) when given.
 */
const fs = require('fs');
const Y = require('./lib/url-find-yield-report');

const arg = (k) => { const a = process.argv.find((x) => x.startsWith(`--${k}=`)); return a ? a.slice(k.length + 3) : null; };
const ledger = arg('ledger') || require('./lib/gap-recovery-ledger').ledgerPathDefault();
if (!ledger || !fs.existsSync(ledger)) { console.error('no ledger found (pass --ledger=PATH)'); process.exit(2); }
const days = Number(arg('days') || 14);
const since = arg('since');
const sinceMs = since ? Date.parse(since) : null;
if (since && !Number.isFinite(sinceMs)) { console.error(`bad --since: ${since}`); process.exit(2); }

const rows = [];
for (const line of fs.readFileSync(ledger, 'utf8').split('\n')) {
  if (!line.includes('"URL_FIND"')) continue;
  try { rows.push(JSON.parse(line)); } catch { /* torn line */ }
}
const nowMs = Date.now();
const reports = [{ title: `URL_FIND yield, last ${days} days`, rep: Y.urlFindYieldReport(rows, { nowMs, days }) }];
if (sinceMs != null) reports.push({ title: `URL_FIND yield since ${since}`, rep: Y.urlFindYieldReport(rows, { nowMs, sinceMs }) });

if (process.argv.includes('--json')) console.log(JSON.stringify({ ledger, reports }, null, 2));
else { console.log(`ledger: ${ledger}\n`); console.log(reports.map((r) => Y.formatYieldReport(r.rep, { title: r.title })).join('\n\n')); }
