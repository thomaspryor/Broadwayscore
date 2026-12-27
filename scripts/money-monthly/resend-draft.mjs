// BRO-9171 (owner, Dec 18: "I don't see any drafts of this email in Resend. Why?"): put the checked
// email into Resend as an UNSENT broadcast draft addressed to the Profitability Scorecard audience, so
// Tom can review it there and press Send himself.
//
// This never sends. It creates or updates a draft only (scripts/lib/resend-draft-upsert.js: GET, then
// PATCH or POST /broadcasts, never /send). Tom sends reader broadcasts by hand (CLAUDE.md §17). The
// draft is named per month, so a rerun replaces the month's draft instead of adding a second one, and a
// month already sent is refused.
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { upsertBroadcastDraft, makeResendRequest } = require('../lib/resend-draft-upsert');
const { buildFromAddress, buildReplyToAddress } = require('../lib/email-templates');
const { topicIdFor } = require('../../src/lib/email-topics.js');
const { hasHelpFlag } = require('../lib/cli-help.js');

const USAGE = 'Usage: node scripts/money-monthly/resend-draft.mjs --file=<html> [--apply]\nCreates or updates an UNSENT Resend broadcast draft for the Profitability Scorecard audience. Dry run without --apply. Never sends.';
if (hasHelpFlag(process.argv.slice(2))) { console.log(USAGE); process.exit(0); }
const arg = (n) => (process.argv.find((a) => a.startsWith(`--${n}=`)) || '').slice(n.length + 3) || undefined;
const file = arg('file');
if (!file) { console.error(USAGE); process.exit(2); }

// The Profitability Scorecard audience (money-monthly-draft.yml uses the same id).
export const MONEY_AUDIENCE_ID = process.env.RESEND_MONEY_AUDIENCE_ID || '8896da5c-a3a9-42d0-8491-99a4c770e241';

const raw = fs.readFileSync(file, 'utf8');
const meta = JSON.parse(fs.readFileSync(file.replace(/\.html$/, '.meta.json'), 'utf8'));
// Same gate as send-preview.mjs: only a file generate.mjs checked against Tom's rules, unchanged since.
const sha = require('node:crypto').createHash('sha256').update(raw).digest('hex');
if (!meta.ownerRules || meta.ownerRules.passed !== true || meta.ownerRules.sha256 !== sha) {
  console.error('Not drafted: this file did not come straight from generate.mjs (owner-rule stamp missing or the HTML changed since). Regenerate it.');
  process.exit(1);
}
const problems = require('./owner-rules.js').checkEmail(raw);
if (problems.length) {
  for (const p of problems) console.error(`OWNER RULE ${p.id}: ${p.problem}`);
  process.exit(1);
}
const month = (meta.window && (meta.window.monthKey || (meta.window.end || '').slice(0, 7))) || new Date().toISOString().slice(0, 7);
const payload = {
  audience_id: MONEY_AUDIENCE_ID,
  topic_id: topicIdFor('money'), // unsubscribe drops only the Profitability Scorecard
  from: buildFromAddress('broadway'),
  reply_to: buildReplyToAddress(),
  subject: meta.subject, // no [DRAFT] prefix: this is the version readers get when Tom sends it
  html: raw, // keeps {{{RESEND_UNSUBSCRIBE_URL}}}, which Resend fills per reader
  name: `Profitability Scorecard ${month}`,
};
if (!process.argv.includes('--apply')) {
  console.log(`[DRY RUN] would create or update the unsent draft "${payload.name}" for audience ${MONEY_AUDIENCE_ID}: ${payload.subject}`);
  process.exit(0);
}
const KEY = process.env.RESEND_API_KEY;
if (!KEY) { console.error('No RESEND_API_KEY'); process.exit(1); }
const r = await upsertBroadcastDraft({ payload, request: makeResendRequest(KEY) });
if (r.action === 'skipped-sent') {
  console.error(`"${payload.name}" was already ${r.sentStatus}; not drafting it again.`);
  process.exit(1);
}
console.log(`Draft ${r.action} (not sent): https://resend.com/broadcasts/${r.id} | ${payload.subject}`);
