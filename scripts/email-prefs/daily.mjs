#!/usr/bin/env node
// BRO-9315: daily upkeep for reader email settings. Runs in sync-followers.yml.
//  1. Give each new Resend contact its prefs_token (the code in their
//     "Choose which emails you get" footer link). Broadcasts print it with
//     {{{contact.prefs_token}}}; a contact without one lands on the page's
//     "email me a link" step, so this only has to catch up, never be perfect.
//  2. End pauses that are due: restore exactly the email types the reader had on.
//
// Usage: node scripts/email-prefs/daily.mjs [--all] [--days=14] [--dry-run] [--no-site-check]
//   --all   token every contact (first run, or after the service key rotates).
//           Checkpoints to $EMAIL_PREFS_CHECKPOINT so a rerun skips done ones.
// Env: RESEND_API_KEY, SUPABASE_SERVICE_ROLE_KEY (signing key).
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { createPrefsClient, planResume, pauseIsDue, buildState, PAUSED_SEGMENT_ID } = require('../../src/lib/email-prefs.js');
const { signingKey, tokenFor, TOKEN_PROPERTY, siteKeyCheck } = require('../../src/lib/email-prefs-token.js');
const { contactProp } = require('../../src/lib/email-topics.js');

const args = process.argv.slice(2);
if (args.includes('--help')) { console.log('Usage: node scripts/email-prefs/daily.mjs [--all] [--days=14] [--dry-run]'); process.exit(0); }
const ALL = args.includes('--all');
const DRY = args.includes('--dry-run');
const daysArg = Number((args.find((a) => a.startsWith('--days=')) || '--days=14').slice(7));
const DAYS = Number.isFinite(daysArg) && daysArg >= 0 ? daysArg : 14; // --days=0: pauses only
const CHECKPOINT = process.env.EMAIL_PREFS_CHECKPOINT || '';

const key = signingKey();
if (!process.env.RESEND_API_KEY || !key) {
  // Fail loud: a green step that skipped would leave paused readers paused past their date.
  console.error('email-prefs daily: RESEND_API_KEY or SUPABASE_SERVICE_ROLE_KEY missing');
  process.exit(1);
}
// 0. Links this job (and other jobs) sign must verify on the live site. A key that
// differs here would quietly break every footer and one-click link these jobs write.
// A bad key skips the token writes only: pauses still resume on their date, then the
// job fails so the run goes red.
let keyProblem = null;
if (!DRY && !args.includes('--no-site-check')) {
  const site = await siteKeyCheck(key);
  if (site === 'mismatch') keyProblem = 'the live site rejects links signed here (signing key differs from Vercel). Set EMAIL_PREFS_SECRET to the same value in both.';
  if (site === 'no-site-key') keyProblem = 'the live site has no email-prefs signing key (SUPABASE_SERVICE_ROLE_KEY / EMAIL_PREFS_SECRET missing on Vercel), so no link would verify.';
  if (keyProblem) console.error(`email-prefs daily: ${keyProblem} No tokens written.`);
  if (site === 'unreachable') console.warn('::warning::email-prefs daily: could not reach the live site to check the signing key (timeout or 5xx); continuing.');
  console.log(`site key check: ${site}`);
}
// 600ms between calls: Resend allows 2/s per team, shared with other jobs.
const c = createPrefsClient({ apiKey: process.env.RESEND_API_KEY, gapMs: 600 });
let errors = 0;

// 1. Tokens.
const done = new Set(CHECKPOINT && fs.existsSync(CHECKPOINT) ? fs.readFileSync(CHECKPOINT, 'utf8').split('\n').filter(Boolean) : []);
const contacts = await c.listContacts('/contacts');
const since = Date.now() - DAYS * 86400000;
// Resend dates look like "2026-12-02 14:58:59.38+00": make them ISO before parsing.
const createdMs = (v) => Date.parse(String(v || '').replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00'));
const targets = keyProblem ? [] : contacts.filter((x) => ALL || createdMs(x.created_at) >= since).filter((x) => !done.has(x.id));
let set = 0;
for (const x of targets) {
  if (DRY) { set++; continue; }
  try {
    await c.req('PATCH', `/contacts/${x.id}`, { properties: { [TOKEN_PROPERTY]: tokenFor(x.email, key) } });
    set++;
    if (CHECKPOINT) fs.appendFileSync(CHECKPOINT, `${x.id}\n`);
  } catch (err) {
    errors++;
    if (errors <= 3) console.error(`token write failed: ${err.message}`);
  }
}
console.log(`tokens: ${set} ${DRY ? 'would be ' : ''}set (${ALL ? 'all' : `created in last ${DAYS} days`}; ${contacts.length} contacts, ${done.size} already checkpointed)`);

// 2. Pauses.
const paused = await c.listContacts(`/segments/${PAUSED_SEGMENT_ID}/contacts`);
let resumed = 0;
for (const p of paused) {
  try {
    const { raw, state } = await c.readState(p.email);
    if (!raw) continue;
    if (!pauseIsDue(contactProp(raw.contact, 'paused_until'))) continue;
    if (DRY) { resumed++; continue; }
    await c.apply(raw.contact.id, planResume(buildState(raw), contactProp(raw.contact, 'paused_topics')));
    resumed++;
  } catch (err) {
    errors++;
    if (errors <= 6) console.error(`resume failed: ${err.message}`);
  }
}
console.log(`pauses: ${paused.length} paused, ${resumed} ${DRY ? 'would be ' : ''}resumed`);
if (keyProblem) { console.error(`email-prefs daily: FAILED, ${keyProblem}`); process.exit(1); }
if (errors) { console.error(`${errors} errors`); process.exit(1); }
