#!/usr/bin/env node
'use strict';
/**
 * send-affiliate-email.js (BRO-9749) — the owner's weekly ticket-commission email.
 *
 *   node scripts/send-affiliate-email.js [--ledger=FILE] [--dry-run --html-out=FILE] [--send-to=ADDR]
 *
 * Reports the last full Monday-Sunday week in New York (--week-start=YYYY-MM-DD to pick one).
 * --ledger   revenue-ledger.json from the private data repo (commission by month; optional)
 * --dry-run  print the subject, write --html-out and the chart PNGs beside it, send nothing
 * --send-to  preview to one address, "[Preview] " in front (never counts as the week's email)
 * --save-inputs=FILE / --inputs-json=FILE  save or replay the fetched data
 *
 * Needs IMPACT_ACCOUNT_SID, IMPACT_AUTH_TOKEN, POSTHOG_PERSONAL_API_KEY, POSTHOG_PROJECT_ID
 * (Partnerize keys optional), RESEND_API_KEY and OWNER_EMAIL to send. Never a broadcast.
 */
require('./lib/cli-help').exitOnHelp(module);
const fs = require('fs');
const aff = require('./lib/affiliate-weekly-email');

const args = Object.fromEntries(process.argv.slice(2).map((a) => {
  const [k, ...v] = a.replace(/^--/, '').split('=');
  return [k, v.length ? v.join('=') : true];
}));
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));

async function main() {
  const today = args['as-of'] || aff.nyDay(Date.now());
  const weekStart = args['week-start'] || aff.lastFullWeek(today);
  const g = args['inputs-json'] ? readJson(args['inputs-json']) : await aff.gatherWeek(weekStart);
  if (args['save-inputs']) fs.writeFileSync(args['save-inputs'], JSON.stringify(g));

  let ledger = null;
  if (args.ledger) {
    if (fs.existsSync(args.ledger)) ledger = readJson(args.ledger);
    else {
      console.error(`[affiliate-email] no revenue ledger at ${args.ledger}; leaving out commission by month`);
      (g.errors = g.errors || []).push('commission by month (finance ledger)');
    }
  }
  const report = aff.buildAffiliateReport(g, { ledger });
  const preview = typeof args['send-to'] === 'string';
  const res = await aff.sendAffiliateEmail(report, {
    dryRun: !!args['dry-run'], to: preview ? args['send-to'] : undefined,
    subjectPrefix: preview ? '[Preview] ' : '', idempotent: !preview,
    onAttempt: () => { if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, 'attempted=true\n'); },
  });
  if (args['dry-run']) console.log(`subject: ${res.subject}`);
  if (args['dry-run'] && args['html-out']) {
    fs.writeFileSync(args['html-out'], res.html);
    for (const [k, png] of Object.entries(res.pngs)) fs.writeFileSync(args['html-out'].replace(/\.html?$/, '') + `-${k}.png`, png);
    console.log(`wrote ${args['html-out']}`);
  }
  if (report.missing.length) console.error(`[affiliate-email] partial: ${report.missing.join('; ')}`);
  // No amounts in logs (owner rule): only whether it went out.
  console.log(res.sent ? `sent (${res.id})` : `not sent: ${res.reason}`);
}

main().catch((e) => { console.error(`[affiliate-email] ${e.message}`); process.exit(1); });
