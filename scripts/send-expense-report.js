#!/usr/bin/env node
/**
 * send-expense-report.js (BRO-9749) — the owner's cost emails, from the finance dashboard's ledgers.
 *
 *   --mode=weekly   Monday check (the 7 days before --as-of, default today in New York)
 *   --mode=monthly  Profit and loss for the month before --as-of
 *   --auto          Weekly on Mondays; monthly on the first business day of a month; else exit quietly
 *
 * Inputs (all read-only):
 *   --ledger-dir=DIR  expense-ledger.json, revenue-ledger.json, review-queue.json
 *                     (default data/finances; CI: the private core-data checkout)
 *   --provider-daily=FILE  data/audit/provider-spend-daily.jsonl (scraping billed daily)
 *   --traffic=FILE    analytics/traffic-history.json (daily visits, monthly only)
 *   --sessions=FILE   data/audit/claude-session-cost.jsonl (monthly only)
 *
 * Output: --dry-run prints subject + writes --html-out; otherwise a transactional send to
 * OWNER_EMAIL (or --send-to, for a preview with "[Preview] " in front). Never a broadcast.
 */
require('./lib/cli-help').exitOnHelp(module);
const fs = require('fs');
const path = require('path');
const { buildWeeklyCheck, buildMonthlyReport, firstBusinessDay, shiftMonth } = require('./lib/expense-report');
const { sendExpenseEmail } = require('./lib/expense-report-email');

const args = Object.fromEntries(process.argv.slice(2).map((a) => {
  const [k, ...v] = a.replace(/^--/, '').split('=');
  return [k, v.length ? v.join('=') : true];
}));

const readJson = (p, fb) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fb; } };
const readJsonl = (p) => { try { return fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { return []; } };
const nyDate = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());

async function main() {
  const asOf = args['as-of'] || nyDate();
  const modes = args.auto ? autoModes(asOf) : [args.mode];
  if (!modes.length) { console.log(`[expense-report] ${asOf}: not a Monday or first business day, nothing to send`); return; }
  if (!modes.every((m) => ['weekly', 'monthly'].includes(m))) throw new Error('--mode=weekly|monthly (or --auto) is required');
  // Each report on its own: a monthly failure must not stop that Monday's weekly email.
  for (const mode of modes) {
    try { await runMode(mode, asOf); } catch (e) { console.error(`[expense-report] ${mode}: ${e.message}`); process.exitCode = 1; }
  }
}

/** Monthly on the first business day, weekly on Mondays; a Monday that is both gets both. */
function autoModes(asOf) {
  const out = [];
  if (asOf === firstBusinessDay(asOf)) out.push('monthly');
  if (new Date(`${asOf}T12:00:00Z`).getUTCDay() === 1) out.push('weekly');
  return out;
}

async function runMode(mode, asOf) {

  const dir = args['ledger-dir'] || 'data/finances';
  const expenses = readJson(path.join(dir, 'expense-ledger.json'), null);
  if (!Array.isArray(expenses) || !expenses.length) throw new Error(`no expense ledger at ${dir}/expense-ledger.json`);
  // Missing inputs must fail loudly: a silent [] would send "no revenue" or drop the scraping section.
  const revenue = readJson(path.join(dir, 'revenue-ledger.json'), null);
  if (mode === 'monthly' && !Array.isArray(revenue)) throw new Error(`no revenue ledger at ${dir}/revenue-ledger.json`);
  const reviewQueue = readJson(path.join(dir, 'review-queue.json'), []);
  const providerPath = args['provider-daily'] || 'data/audit/provider-spend-daily.jsonl';
  if (mode === 'weekly' && !fs.existsSync(providerPath)) throw new Error(`no provider usage file at ${providerPath}`);
  const providerDaily = readJsonl(providerPath);

  let report;
  if (mode === 'weekly') {
    report = buildWeeklyCheck({ expenses, providerDaily, reviewQueue, asOf });
  } else {
    // A path given on purpose (CI) must exist: a silent {} would send a report with no visit numbers.
    if (args.traffic && !fs.existsSync(args.traffic)) throw new Error(`--traffic file not found: ${args.traffic}`);
    const traffic = readJson(args.traffic || 'analytics/traffic-history.json', {});
    const sessions = readJsonl(args.sessions || 'data/audit/claude-session-cost.jsonl');
    report = buildMonthlyReport({ expenses, revenue, visitsDaily: traffic.daily || [], sessionCost: sessions, month: shiftMonth(asOf.slice(0, 7), -1) });
  }

  const preview = args['send-to'] || args.preview;
  const res = await sendExpenseEmail(report, {
    to: typeof args['send-to'] === 'string' ? args['send-to'] : undefined,
    subjectPrefix: preview ? '[Preview] ' : '',
    dryRun: !!args['dry-run'],
    idempotent: !preview,
  });
  if (args['html-out']) fs.writeFileSync(args['html-out'], res.html);
  if (args['png-dir'] && res.pngs) for (const [k, buf] of Object.entries(res.pngs)) fs.writeFileSync(path.join(args['png-dir'], `cost-${k}.png`), buf);
  // Counts and subject only: amounts stay out of public CI logs.
  console.log(`[expense-report] ${mode} ${asOf}: ${res.sent ? `sent (${res.id})` : res.reason}; subject length ${res.subject.length}`);
  if (args['dry-run']) console.log(res.subject);
  if (!res.sent && !res.alreadySent && !args['dry-run']) process.exitCode = 1;
}

module.exports = { autoModes };

if (require.main === module) main().catch((e) => { console.error(`[expense-report] ${e.message}`); process.exit(1); });
