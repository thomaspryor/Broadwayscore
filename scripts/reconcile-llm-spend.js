#!/usr/bin/env node
/**
 * Compare the LLM usage ledger to vendor receipts for a month (BRO-7521).
 * Receipts live in data/audit/llm-vendor-receipts.json (month -> provider ->
 * {usd, source}); add a month once the invoice is in. A provider whose ledger
 * total is >20% off its receipt prints a GAP line and, in CI, a ::warning::.
 * A provider with an earlier receipt but none for this month warns too: receipts stopped after
 * October 2026 and this check went quiet while the bill doubled (BRO-10487).
 *   node scripts/reconcile-llm-spend.js [--month=YYYY-MM]   (default: last month)
 * Exit 0 always: reconciliation is observation, not a gate.
 */
const fs = require('fs');
const path = require('path');
const { readRows } = require('./lib/llm-usage-summary');
const { reconcile, previousMonth, readPrivateMeters, receiptsOverdue } = require('./lib/llm-spend-reconcile');

const RECEIPTS = path.join(__dirname, '..', 'data', 'audit', 'llm-vendor-receipts.json');
const arg = process.argv.find((a) => a.startsWith('--month='));
const month = arg ? arg.slice(8) : previousMonth();
let receipts = {};
try { receipts = JSON.parse(fs.readFileSync(RECEIPTS, 'utf8')); } catch { /* no receipts yet */ }
// Show Takes meters its calls in the private data repo (BRO-9968); only the fixed lines of
// shared-spend-log.js reach the public CI log.
const DATA_DIRS = ['/tmp/core-data-checkout', path.join(__dirname, '..', '..', 'broadway-scorecard-data')];
const res = reconcile({ rows: [...readRows(), ...readPrivateMeters(DATA_DIRS, month)], receipts, month });
if (!receipts[month]) console.log(`${month}: no receipts in data/audit/llm-vendor-receipts.json; ledger only`);
for (const l of res.lines) console.log(l);
const firstWeek = arg || new Date().getUTCDate() <= 7;
const overdue = receiptsOverdue(receipts, month);
if (process.env.GITHUB_ACTIONS && overdue.length && firstWeek) console.log(`::warning title=LLM receipt missing::${month} ${overdue.join(', ')}: add the month's usage total to data/audit/llm-vendor-receipts.json`);
// Warn in CI only during the first week of the month so a standing gap does not repeat daily.
if (process.env.GITHUB_ACTIONS && res.flagged.length && firstWeek) console.log(`::warning title=LLM spend gap::${month} ${res.flagged.join(', ')} ledger differs from receipts by more than 20%`);
