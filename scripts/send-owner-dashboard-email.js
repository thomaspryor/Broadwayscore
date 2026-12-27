#!/usr/bin/env node
'use strict';
/**
 * send-owner-dashboard-email.js (BRO-9749) — a Monday owner email drawn from the saved dashboard.
 *
 *   node scripts/send-owner-dashboard-email.js --kind=revenue|app --page=FILE [--dry-run --html-out=FILE] [--send-to=ADDR]
 *
 * --page     ceo-dashboard.json from the private data repo (built by ceo-dashboard.yml)
 * --dry-run  print the subject, write --html-out, send nothing
 * --send-to  preview to one address, "[Preview] " in front (never counts as the week's email)
 *
 * Refuses a page whose week is not the last full Monday-Sunday week in New York, so an old page is
 * never mailed as news. Needs RESEND_API_KEY and OWNER_EMAIL to send. Never a broadcast. The log
 * carries no figures.
 */
require('./lib/cli-help').exitOnHelp(module);
const fs = require('fs');
const { sendDashboardEmail } = require('./lib/ceo-dashboard/send-email');

const args = Object.fromEntries(process.argv.slice(2).map((a) => { const [k, ...v] = a.replace(/^--/, '').split('='); return [k, v.length ? v.join('=') : true]; }));

// A provider response or parser error can include private report data.
const sharedLog = process.env.CI || process.env.GITHUB_ACTIONS;
async function main() {
  if (typeof args.page !== 'string') throw new Error('--page is required');
  const { view } = JSON.parse(fs.readFileSync(args.page, 'utf8'));
  const res = await sendDashboardEmail(args.kind, view, {
    dryRun: !!args['dry-run'], to: typeof args['send-to'] === 'string' ? args['send-to'] : undefined,
  });
  if (args['dry-run'] && typeof args['html-out'] === 'string') fs.writeFileSync(args['html-out'], res.html);
  if (sharedLog) {
    console.log(res.sent ? 'Email accepted.' : res.alreadySent ? 'Already sent.' : 'Preview only.');
    return;
  }
  console.log(res.sent ? `sent (${res.id})` : `not sent: ${res.reason}`);
}

main().catch((e) => {
  console.error(sharedLog ? '[dashboard-email] Failed. Check the saved week and provider history before retrying.' : `[dashboard-email] ${e.message}`);
  process.exitCode = 1;
});
