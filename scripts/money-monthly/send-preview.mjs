// BRO-6773: send the money-monthly [DRAFT] preview to the OWNER ONLY, as a
// transactional email (never a broadcast, CLAUDE.md §17). Same guard as
// scripts/newsletter/send-test.mjs: CI=true, MONEY_SEND=1 or --force to send.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { buildUnsubscribeUrl, buildFromAddress, buildReplyToAddress } = require('../lib/email-templates');
const { hasHelpFlag } = require('../lib/cli-help.js');
if (hasHelpFlag(process.argv.slice(2))) {
  console.log('Usage: node scripts/money-monthly/send-preview.mjs --file=<html> [--force]\nOwner-only transactional preview. Dry run unless CI=true, MONEY_SEND=1 or --force.');
  process.exit(0);
}
const arg = (n) => (process.argv.find((a) => a.startsWith(`--${n}=`)) || '').slice(n.length + 3) || undefined;
const file = arg('file');
if (!file) { console.error('--file=<html> required'); process.exit(1); }
const owner = process.env.MONEY_PREVIEW_RECIPIENT || process.env.OWNER_EMAIL || 'thomas.pryor@gmail.com';
const meta = JSON.parse(fs.readFileSync(file.replace(/\.html$/, '.meta.json'), 'utf8'));
// Tom's standing rules (owner-rules.js): a draft that breaks one never reaches him. The bytes checked are the bytes sent.
const raw = fs.readFileSync(file, 'utf8');
{
  // The full check (incl. rules that need the issue data) runs in generate.mjs, which stamps the meta with the
  // HTML's hash. A file it did not pass, or one edited since, is refused here.
  const sha = require('node:crypto').createHash('sha256').update(raw).digest('hex');
  if (!meta.ownerRules || meta.ownerRules.passed !== true || meta.ownerRules.sha256 !== sha) {
    console.error('Not sent: this draft did not come straight from generate.mjs (owner-rule stamp missing or the HTML changed since). Regenerate it.');
    process.exit(1);
  }
  const problems = require('./owner-rules.js').checkEmail(raw);
  if (problems.length) {
    for (const p of problems) console.error(`OWNER RULE ${p.id}: ${p.problem}`);
    console.error('Not sent. Fix the generator; the list is scripts/money-monthly/OWNER-RULES.md');
    process.exit(1);
  }
}
const prefix = process.env.MONEY_SUBJECT_PREFIX || '[DRAFT]';
const subject = `${prefix} ${meta.subject}`;
const html = raw.replace(/\{\{\{RESEND_UNSUBSCRIBE_URL\}\}\}/g, buildUnsubscribeUrl(owner, 'broadway'));
const allow = process.env.CI === 'true' || process.env.MONEY_SEND === '1' || process.argv.includes('--force');
if (!allow) { console.log('[DRY RUN] would send to owner only:', subject); process.exit(0); }
const KEY = process.env.RESEND_API_KEY;
if (!KEY) { console.error('No RESEND_API_KEY'); process.exit(1); }
const res = await fetch('https://api.resend.com/emails', {
  method: 'POST', signal: AbortSignal.timeout(60000),
  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}` },
  body: JSON.stringify({ from: buildFromAddress('broadway'), reply_to: buildReplyToAddress(), to: [owner], subject, html }),
});
const json = await res.json();
if (!res.ok) { console.error('Send failed:', json); process.exit(1); }
console.log('Sent:', json.id, '|', subject);
