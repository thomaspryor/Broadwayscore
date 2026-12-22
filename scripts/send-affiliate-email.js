#!/usr/bin/env node
'use strict';
/**
 * send-affiliate-email.js (BRO-9749) — the owner's weekly ticket-commission email.
 *
 *   node scripts/send-affiliate-email.js [--ledger=FILE] [--dry-run --html-out=FILE] [--send-to=ADDR]
 *
 * --ledger   revenue-ledger.json from the private data repo (commission by month; optional)
 * --dry-run  print the subject, write --html-out and the chart PNGs beside it, send nothing
 * --send-to  preview to one address, "[Preview] " in front (never counts as the week's email)
 * --stats-json / --history-json / --clicks-json  replay saved inputs instead of calling the APIs
 *
 * Needs IMPACT_ACCOUNT_SID, IMPACT_AUTH_TOKEN, POSTHOG_PERSONAL_API_KEY, POSTHOG_PROJECT_ID
 * (Partnerize keys optional), RESEND_API_KEY and OWNER_EMAIL to send. Never a broadcast.
 */
const fs = require('fs');
const path = require('path');
const aff = require('./lib/affiliate-email');

const args = Object.fromEntries(process.argv.slice(2).map((a) => {
  const [k, ...v] = a.replace(/^--/, '').split('=');
  return [k, v.length ? v.join('=') : true];
}));
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));

async function main() {
  const stats = args['stats-json'] ? readJson(args['stats-json']) : await require('./lib/affiliate-stats').getAffiliateStats({
    days: 7, completeDays: true, includeWoW: true, includeSurfaces: true, retry: true,
    timeoutMs: require('./lib/affiliate-stats').CI_FETCH_TIMEOUT_MS,
  });
  const history = args['history-json'] ? readJson(args['history-json']) : await aff.gatherHistory(stats.window.startDate);

  let clicks = null;
  if (args['clicks-json']) clicks = readJson(args['clicks-json']);
  else {
    try {
      const weeks = [...history.slice(-aff.HISTORY_WEEKS).map((h) => h.weekStart), stats.window.startDate];
      const rows = await require('./lib/provider-fetch-retry').fetchWithOneRetry(() => require('./lib/affiliate-stats').fetchPosthogDailyClicks(7 * weeks.length + 2, { timeoutMs: require('./lib/affiliate-stats').CI_FETCH_TIMEOUT_MS }), 'posthog', { logPrefix: '[affiliate-email]' });
      const sums = aff.weeklyClicks(rows, weeks);
      clicks = { current: sums[sums.length - 1], history: sums.slice(0, -1) };
    } catch (e) { console.error(`[affiliate-email] ticket clicks did not load (${e.message}); sending without them`); }
  }

  let ledger = null;
  if (args.ledger) {
    if (fs.existsSync(args.ledger)) ledger = readJson(args.ledger);
    else console.error(`[affiliate-email] no revenue ledger at ${args.ledger}; leaving out commission by month`);
  }

  const report = aff.buildAffiliateReport({ stats, history, clicks, ledger });
  if (args['save-inputs']) {
    const dir = args['save-inputs'];
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'stats.json'), JSON.stringify(stats));
    fs.writeFileSync(path.join(dir, 'history.json'), JSON.stringify(history));
    if (clicks) fs.writeFileSync(path.join(dir, 'clicks.json'), JSON.stringify(clicks));
  }
  const preview = typeof args['send-to'] === 'string';
  const res = await aff.sendAffiliateEmail(report, {
    dryRun: !!args['dry-run'], to: preview ? args['send-to'] : undefined,
    subjectPrefix: preview ? '[Preview] ' : '', idempotent: !preview,
  });
  if (args['dry-run']) console.log(`subject: ${res.subject}`);
  if (args['dry-run'] && args['html-out']) {
    fs.writeFileSync(args['html-out'], res.html);
    for (const [k, png] of Object.entries(res.pngs)) fs.writeFileSync(args['html-out'].replace(/\.html?$/, '') + `-${k}.png`, png);
    console.log(`wrote ${args['html-out']}`);
  }
  // No amounts in logs (owner rule): only whether it went out.
  console.log(res.sent ? `sent (${res.id})` : `not sent: ${res.reason}`);
}

main().catch((e) => { console.error(`[affiliate-email] ${e.message}`); process.exit(1); });
