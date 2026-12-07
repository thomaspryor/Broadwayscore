#!/usr/bin/env node
'use strict';
/**
 * Weekly scraper cost email (BRO-8933). Usage:
 *   node scripts/send-weekly-scraper-cost-email.js --dry-run   # print the email, send nothing
 *   node scripts/send-weekly-scraper-cost-email.js             # one transactional send to OWNER_EMAIL (RESEND_API_KEY)
 */
const billed = require('./lib/billed-spend-summary');
const { buildWeeklyScraperCostEmail } = require('./lib/weekly-scraper-cost-email');
const { postJSON } = require('./lib/email-templates');
const { enforceTypeFloor } = require('./lib/email-type-floor');

(async () => {
  const dryRun = process.argv.includes('--dry-run');
  const email = buildWeeklyScraperCostEmail(billed.readDays());
  if (!email) { console.error('No ledger rows in data/audit/provider-spend-daily.jsonl; nothing to send.'); process.exit(1); }
  if (dryRun) { console.log(`Subject: ${email.subject}\n\n${email.text}\n\n(${email.text.split(/\s+/).length} words)`); return; }
  const { RESEND_API_KEY, OWNER_EMAIL } = process.env;
  if (!RESEND_API_KEY || !OWNER_EMAIL) { console.error('RESEND_API_KEY or OWNER_EMAIL not set'); process.exit(1); }
  const res = await postJSON('https://api.resend.com/emails',
    { from: 'BWSC Cost Watch <updates@broadwayscorecard.com>', to: [OWNER_EMAIL], subject: email.subject, html: enforceTypeFloor(email.html), text: email.text },
    { Authorization: `Bearer ${RESEND_API_KEY}` });
  console.log(`Sent "${email.subject}" (id ${res && res.id})`);
})().catch((e) => { console.error(`Send failed: ${e.message}`); process.exit(1); });
