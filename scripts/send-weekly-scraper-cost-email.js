#!/usr/bin/env node
'use strict';
/**
 * Weekly scraper cost email (BRO-8933). Usage:
 *   node scripts/send-weekly-scraper-cost-email.js --dry-run   # print the email, send nothing
 *   node scripts/send-weekly-scraper-cost-email.js             # one transactional send to OWNER_EMAIL (manual only)
 *   node scripts/send-weekly-scraper-cost-email.js --html-out=F --subject-out=G
 *       # BRO-8974: write the summary HTML and subject to files and print nothing else. scraper-cost-report.yml puts
 *       # them at the top of its Monday report, which is the only scheduled scraper cost email (the owner asked for one).
 * Sends through owner-email-send.js (the allowlisted transactional sender, never a broadcast: CLAUDE.md rule 17).
 * One send per ISO week: an earlier non-bounced copy in Resend's list skips the send.
 *   --ledger=F reads another ledger file (tests use a fixture).
 */
const { hasHelpFlag } = require('./lib/cli-help.js');
if (hasHelpFlag(process.argv.slice(2))) {
  console.log('Usage: node scripts/send-weekly-scraper-cost-email.js [--dry-run | --html-out=F --subject-out=G [--ledger=F] | --force]');
  process.exit(0);
}
const billed = require('./lib/billed-spend-summary');
const { buildWeeklyScraperCostEmail } = require('./lib/weekly-scraper-cost-email');
const { sendOwnerEmail, findEarlierSend } = require('./lib/owner-email-send');
const { enforceTypeFloor } = require('./lib/email-type-floor');

function weekKey(d = new Date()) {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const dow = t.getUTCDay() || 7; t.setUTCDate(t.getUTCDate() + 4 - dow);
  const y = t.getUTCFullYear();
  return `${y}-W${String(Math.ceil(((t - Date.UTC(y, 0, 1)) / 86400000 + 1) / 7)).padStart(2, '0')}`;
}

const STALE_LEDGER_DAYS = 3;
const argVal = (name) => { const a = process.argv.find((x) => x.startsWith(`--${name}=`)); return a ? a.slice(name.length + 3) : null; };

(async () => {
  const htmlOut = argVal('html-out'); const subjectOut = argVal('subject-out');
  if (htmlOut || subjectOut) {
    // Public repo: the workflow log is public, so this mode prints a fixed line only, never numbers.
    // --ledger=F reads another ledger (tests use a fixture). A stale ledger (the daily health check that writes it
    // stopped) gets a visible warning on top, so an old total never reads as this week's.
    const ledger = argVal('ledger');
    const days = ledger ? billed.readDays(ledger) : billed.readDays();
    const e = buildWeeklyScraperCostEmail(days);
    if (!e) { console.log('No billed ledger rows; summary skipped.'); process.exit(1); }
    const fs = require('fs');
    const newest = days[days.length - 1].day;
    const ageDays = Math.floor((Date.now() - Date.parse(`${newest}T00:00:00Z`)) / 86400000);
    const stale = ageDays > STALE_LEDGER_DAYS
      ? `<p style="margin:0 0 12px;padding:8px 10px;background:#fef3c7;border-radius:6px;font-size:14px;">These billed numbers are ${ageDays} days old (newest ledger day ${newest}). The daily job that records the bills may have stopped.</p>`
      : '';
    if (htmlOut) fs.writeFileSync(htmlOut, stale + e.html);
    if (subjectOut) fs.writeFileSync(subjectOut, e.subject.replace(/^\[BWSC\] /, ''));
    console.log('Billed summary written.');
    return;
  }
  const dryRun = process.argv.includes('--dry-run');
  const force = process.argv.includes('--force');
  const email = buildWeeklyScraperCostEmail(billed.readDays());
  if (!email) { console.error('No rows in the provider spend ledger; nothing to send.'); process.exit(1); }
  if (dryRun) { console.log(`Subject: ${email.subject}\n\n${email.text}\n\n(${email.text.split(/\s+/).length} words)`); return; }
  const to = process.env.OWNER_EMAIL;
  if (!process.env.RESEND_API_KEY || !to) { console.error('RESEND_API_KEY or OWNER_EMAIL not set'); process.exit(1); }
  const wk = weekKey();
  const needle = `Scraper cost (${wk})`;
  const subject = email.subject.replace('Scraper cost', needle);
  if (!force) {
    const earlier = await findEarlierSend({ subjectNeedle: needle, to });
    if (earlier) { console.log(`Already sent this week (${earlier.id}); skipping.`); return; }
  }
  const r = await sendOwnerEmail({ fromName: 'BWSC Scraper Costs', subject, html: enforceTypeFloor(email.html), to, keyPrefix: 'scraper-cost', weekKey: wk, payloadHash: String(Math.round(email.totalMonthly)) });
  console.log(`Sent weekly scraper cost email for ${wk} (id ${r.id})`);
})().catch((e) => { console.error(`Send failed: ${e.message}`); process.exit(1); });
