#!/usr/bin/env node
/**
 * Monthly money-research spend cap (BRO-9171). The owner approved about $45-75 a month for paid research
 * (scripts/lib/research-cost.js MONTHLY_RESEARCH_CAP_USD). deep-research-commercial.js asks this file how many
 * estimate-sized OpenAI runs still fit this calendar month (UTC), counting every row of
 * data/deep-research-cost-log.json stamped this month plus what the current run has spent.
 *
 *   node scripts/money-research-budget.js     # prints month-to-date spend and runs left
 */
const fs = require('fs');
const path = require('path');
const { apiRunsAllowed, MONTHLY_RESEARCH_CAP_USD } = require('./lib/research-cost');

/** Dollars of cost-log rows whose timestamp falls in the same UTC calendar month as nowIso. */
function monthToDateSpend(costLog, nowIso) {
  const month = String(nowIso || '').slice(0, 7);
  if (!/^\d{4}-\d{2}$/.test(month)) return 0;
  let total = 0;
  for (const row of Array.isArray(costLog) ? costLog : []) {
    if (!row || String(row.timestamp || '').slice(0, 7) !== month) continue;
    const c = Number(row.cost);
    if (Number.isFinite(c) && c > 0) total += c;
  }
  return total;
}

/** Runs still allowed this month: cost-log rows this month plus this run's spend so far. */
function monthlyRunsLeft(costLog, nowIso, runSpend = 0) {
  return apiRunsAllowed(monthToDateSpend(costLog, nowIso) + (Number(runSpend) || 0));
}

function readCostLog(file = path.join(__dirname, '..', 'data', 'deep-research-cost-log.json')) {
  try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); return Array.isArray(j) ? j : []; } catch { return []; }
}

module.exports = { monthToDateSpend, monthlyRunsLeft, readCostLog };

if (require.main === module) {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log('Usage: node scripts/money-research-budget.js   (prints month-to-date research spend and runs left)');
    process.exit(0);
  }
  const log = readCostLog();
  const now = new Date().toISOString();
  console.log(`money research ${now.slice(0, 7)}: $${monthToDateSpend(log, now).toFixed(2)} of $${MONTHLY_RESEARCH_CAP_USD} spent, ${monthlyRunsLeft(log, now)} run(s) left`);
}
