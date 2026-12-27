#!/usr/bin/env node
'use strict';
/**
 * audit-short-title-aka.js (BRO-9372): shows opening within --days whose short title ("Bill Bailey" for
 * "Bill Bailey: Vaudevillean") the review matchers would not admit, and which need an akaTitles entry.
 * Runs daily in data-health-check.yml so the fix lands weeks ahead, not the day before opening.
 *
 *   node scripts/audit-short-title-aka.js [--days=30] [--strict] [--alert] [--plan-cmd=bro-N]
 *   --strict    exit 1 when any show has the gap
 *   --alert     file/refresh one worker card (audit-alert router); resolves it when clean
 *   --plan-cmd  print the new-fix-plan.js command that fixes every row, under that plan id
 * Exit 3 when shows.json cannot be read or any show could not be checked (no decision is routed then, so a
 * card is never closed blind).
 */
const fs = require('fs');
const path = require('path');
const { shortTitleAkaGaps, fixPlanCommand, decideShortTitleAkaAlert } = require('./lib/short-title-aka-sweep');

const argv = process.argv.slice(2);
const arg = (n) => { const a = argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : null; };

let shows;
try {
  const raw = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'shows.json'), 'utf8'));
  shows = Array.isArray(raw) ? raw : raw.shows;
  if (!Array.isArray(shows) || shows.length === 0) throw new Error('no shows');
} catch (err) {
  console.error(`audit-short-title-aka: cannot read data/shows.json (${err.message})`);
  process.exit(3);
}

const days = Number(arg('days') || 30);
if (!Number.isFinite(days) || days < 0) { console.error(`audit-short-title-aka: --days must be a non-negative number (got ${arg('days')})`); process.exit(2); }
const { rows, errors } = shortTitleAkaGaps(shows, { days });
for (const e of errors) console.error(`audit-short-title-aka: could not check ${e.id}: ${e.message}`);
console.log(`short-title akaTitles gaps (opening within ${days}d): ${rows.length}`);
for (const r of rows) console.log(`  ${r.id} opens ${r.openingDate} (${r.days}d): "${r.lead}" ${r.status}`);
if (arg('plan-cmd') && rows.length) console.log(`\n${fixPlanCommand(rows, arg('plan-cmd'))}`);

(async () => {
  // A show the check threw on is unjudged: route nothing (resolving would close a real card blind).
  if (errors.length) { process.exitCode = 3; return; }
  if (argv.includes('--alert')) {
    const { routeAuditDecisions } = require('./lib/audit-alert');
    await routeAuditDecisions(decideShortTitleAkaAlert(rows), 'audit-short-title-aka');
  }
  process.exitCode = argv.includes('--strict') && rows.length ? 1 : 0;
})().catch((err) => { console.error(`audit-short-title-aka: alert step failed: ${err.stack || err.message}`); process.exitCode = 3; });
