#!/usr/bin/env node
/**
 * send-follow-notifications.js — the weekly "show updates" email (BRO-9318).
 *
 * One email per reader, covering every show they follow (the follow form,
 * data/followers.json) or saved to Want to See (accounts, Supabase watchlist),
 * sent only in weeks when at least one of those shows has news. What counts
 * as news: scripts/lib/show-updates.js (detected by detect-show-changes.js
 * into data/audit/show-changes-digest.json). Design: scripts/lib/show-updates-email.js.
 *
 * ON/OFF: SHOW_UPDATES_SEND_ENABLED below. While it is false the script only
 * reports who would get what (and writes previews with --preview-dir); the
 * digest keeps its news (aged out after 30 days by follow-digest-prune.js).
 *
 * Delivery-safe: a show's news leaves the digest only once every reader of
 * that show got their email; a checkpoint stops a re-run from sending twice.
 *
 * Usage:
 *   node scripts/send-follow-notifications.js [--dry-run] [--preview-dir=DIR]
 *        [--only=email] [--no-watchlist] [--allow-local-send]
 *   A real send outside CI is refused unless --allow-local-send (BRO-791).
 *
 * Env: RESEND_API_KEY, NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY,
 *      DISCORD_WEBHOOK_ALERTS
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { sendAlert } = require('./lib/discord-notify');
const { hasHelpFlag } = require('./lib/cli-help.js');
const { enforceLocalSendGuard } = require('./lib/local-send-guard');
const { unfollowedShowIds, dropAgedChanges } = require('./lib/follow-digest-prune');
const { postJSON, sleep, buildUnfollowUrl, buildFromAddress, buildReplyToAddress } = require('./lib/email-templates');
const { readerNews, groupShowsByReader, sendGate, recordSend } = require('./lib/show-updates');
const { buildShowUpdatesEmail } = require('./lib/show-updates-email');

// On: Tom approved the design (BRO-9318, Dec 14 2026). Set false to stop
// sending; the weekly run then only reports and clears the week's news.
const SHOW_UPDATES_SEND_ENABLED = true;

const USAGE = `send-follow-notifications.js — weekly show updates email (BRO-9318).

Usage:
  node scripts/send-follow-notifications.js [--dry-run] [--preview-dir=DIR] [--only=email] [--no-watchlist] [--allow-local-send]
  node scripts/send-follow-notifications.js --help, -h    print this usage and exit
`;

const ROOT = path.join(__dirname, '..');
// SHOW_UPDATES_AUDIT_DIR: tests point this at a scratch folder.
const AUDIT_DIR = process.env.SHOW_UPDATES_AUDIT_DIR || path.join(ROOT, 'data', 'audit');
const DIGEST_PATH = path.join(AUDIT_DIR, 'show-changes-digest.json');
const FOLLOWERS_PATH = path.join(ROOT, 'data', 'followers.json');
const SHOWS_PATH = path.join(ROOT, 'data', 'shows.json');
const CHECKPOINT_PATH = path.join(AUDIT_DIR, 'follow-send-checkpoint.json');

const MAX_SENDS_PER_RUN = 500;

function arg(name) {
  const hit = process.argv.find(a => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
}

function loadJSON(filePath) {
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { return null; }
}

function mask(email) {
  return String(email).replace(/(.{2}).*(@.*)/, '$1***$2');
}

// Checkpoint keys are per reader per show's news, so a partial run never
// repeats a show a reader already got. The reader is a hash: the checkpoint
// is committed to the public repo and must never hold an email address.
function readerHash(email) {
  return crypto.createHash('sha1').update(String(email).toLowerCase()).digest('hex').slice(0, 16);
}
function itemKey(email, item) {
  const fp = crypto.createHash('sha1')
    .update(item.changes.map(c => `${c.type}:${c.message}`).join('|'))
    .digest('hex').slice(0, 10);
  return `${readerHash(email)}:${item.show.id}:${fp}`;
}

// Optional helpers from the email settings work (BRO-9315). Absent until it lands.
function prefsHelpers() {
  const out = { topicId: null, settingsUrl: null, oneClickUrl: null };
  // These modules come with the email settings work (BRO-9315) and may not
  // exist yet, so they are loaded by computed path (a literal require of a
  // missing file breaks the build dependency scanner).
  const optional = name => require(path.join(__dirname, '..', 'src', 'lib', name)); // build-deps: none
  try {
    const topics = optional('email-topics.js'); // build-deps: none
    out.topicId = topics.topicIdFor ? topics.topicIdFor('show_updates') : null;
  } catch { /* not landed yet */ }
  try {
    const tok = optional('email-prefs-token.js'); // build-deps: none
    const key = tok.signingKey ? tok.signingKey() : null;
    if (key && tok.settingsUrl) {
      out.settingsUrl = (email) => tok.settingsUrl(email, key);
      out.oneClickUrl = tok.oneClickUrl
        ? (email) => tok.oneClickUrl(email, 'show_updates', key)
        : (email) => tok.settingsUrl(email, key).replace('/email-settings?', '/api/email-prefs/one-click?') + '&topic=show_updates';
    }
  } catch { /* not landed yet */ }
  return out;
}

// Want to See rows joined to account emails (service role).
async function loadWatchlist() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  const h = { apikey: key, Authorization: `Bearer ${key}` };
  const rows = [];
  for (let offset = 0; ; offset += 1000) {
    const res = await fetch(`${url}/rest/v1/watchlist?select=user_id,show_id&order=id&limit=1000&offset=${offset}`, { headers: h, signal: AbortSignal.timeout(60000) });
    if (!res.ok) throw new Error(`watchlist HTTP ${res.status}`);
    const page = await res.json();
    rows.push(...page);
    if (page.length < 1000) break;
  }
  const emails = new Map();
  for (let page = 1; ; page++) {
    const res = await fetch(`${url}/auth/v1/admin/users?page=${page}&per_page=1000`, { headers: h, signal: AbortSignal.timeout(60000) });
    if (!res.ok) throw new Error(`auth users HTTP ${res.status}`);
    const { users = [] } = await res.json();
    for (const u of users) if (u.email && (u.email_confirmed_at || u.confirmed_at)) emails.set(u.id, u.email);
    if (users.length < 1000) break;
  }
  return rows.filter(r => emails.has(r.user_id)).map(r => ({ email: emails.get(r.user_id), showId: r.show_id }));
}

// Readers globally unsubscribed in Resend never get this (CAN-SPAM/PECR).
async function loadUnsubscribed(apiKey) {
  const out = new Set();
  if (!apiKey) return out;
  let after = null;
  for (let i = 0; ; i++) {
    // Fail closed: a truncated list could mail someone who unsubscribed.
    if (i >= 500) throw new Error('resend contacts: more than 50,000 contacts, refusing to guess');
    const res = await fetch(`https://api.resend.com/contacts?limit=100${after ? `&after=${after}` : ''}`, { headers: { Authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(60000) });
    if (!res.ok) throw new Error(`resend contacts HTTP ${res.status}`);
    const j = await res.json();
    const data = j.data || [];
    for (const c of data) if (c.unsubscribed && c.email) out.add(c.email.toLowerCase());
    if (!j.has_more || !data.length) break;
    after = data[data.length - 1].id;
    await sleep(600); // Resend allows ~2 requests a second
  }
  return out;
}

async function main() {
  if (hasHelpFlag(process.argv.slice(2))) { console.log(USAGE); return; }
  const previewDir = arg('preview-dir');
  const only = (arg('only') || '').toLowerCase() || null;
  // Three modes: --dry-run/--preview-dir (look, change nothing); switched off
  // (the scheduled run: report who would get what, then clear that news as if
  // sent, so turning it on starts from this week's news, not a month of
  // backlog); on (send).
  const noWatchlist = process.argv.includes('--no-watchlist');
  // --only and --no-watchlist see part of the readers, so they never change state.
  const LOOK_ONLY = process.argv.includes('--dry-run') || !!previewDir || !!only || noWatchlist;
  const DRY_RUN = LOOK_ONLY || !SHOW_UPDATES_SEND_ENABLED;
  enforceLocalSendGuard('send-follow-notifications.yml', { previewFlags: ['--dry-run', '--preview-dir'] });
  const RESEND_API_KEY = process.env.RESEND_API_KEY;

  console.log('Weekly show updates');
  console.log('===================\n');
  if (!SHOW_UPDATES_SEND_ENABLED) console.log('** Sending is switched OFF (SHOW_UPDATES_SEND_ENABLED). Report only. **\n');
  else if (DRY_RUN) console.log('** DRY RUN: no emails will be sent **\n');
  if (!DRY_RUN && !RESEND_API_KEY) { console.log('Missing RESEND_API_KEY, skipping sends'); return; }

  const digest = loadJSON(DIGEST_PATH);
  if (!digest || !digest.changes || !Object.keys(digest.changes).length) { console.log('No news in the digest. Nothing to send.'); return; }
  if (!LOOK_ONLY && sendGate(digest, loadJSON(CHECKPOINT_PATH)) === 'wait') { console.log(`The last email went out ${digest.lastSentAt}; one a week, so nothing is sent.`); return; }

  const followers = (loadJSON(FOLLOWERS_PATH) || {}).followers || {};
  let watchlist = [];
  let watchlistLoaded = false;
  if (!noWatchlist) {
    watchlist = await loadWatchlist();
    if (watchlist === null) {
      // Fail closed: without the watchlist, Want to See readers would lose their news.
      if (!LOOK_ONLY) { console.error('No Supabase credentials: refusing to run without Want to See readers.'); process.exit(1); }
      console.log('No Supabase credentials: Want to See readers left out of this look.');
      watchlist = [];
    } else {
      watchlistLoaded = true;
    }
  }
  const readers = groupShowsByReader(followers, watchlist);
  console.log(`Readers: ${readers.size} (${Object.values(followers).flat().length} follows, ${watchlist.length} Want to See saves)`);

  // Housekeeping: drop news for shows nobody follows or saved, and news older
  // than 30 days. Skipped when the reader list came back empty (a bad sync
  // must not wipe every show's pending news).
  {
    const watched = {};
    for (const [showId, list] of Object.entries(followers)) watched[showId] = list;
    for (const r of watchlist) (watched[r.showId] = watched[r.showId] || []).push(r.email);
    const unwatched = readers.size > 0 && watchlistLoaded ? unfollowedShowIds(digest.changes, watched) : [];
    for (const id of unwatched) delete digest.changes[id];
    const aged = dropAgedChanges(digest.changes);
    if ((unwatched.length || aged) && !LOOK_ONLY) fs.writeFileSync(DIGEST_PATH, JSON.stringify(digest, null, 2));
    if (unwatched.length || aged) console.log(`Housekeeping: dropped news for ${unwatched.length} unwatched shows, ${aged} items older than 30 days`);
  }

  const shows = loadJSON(SHOWS_PATH);
  const showsArr = Array.isArray(shows) ? shows : (shows?.shows || Object.values(shows || {}));
  const showsMap = new Map(showsArr.map(s => [s.id, s]));
  const state = digest.currentState || {};

  const unsubscribed = DRY_RUN && !RESEND_API_KEY ? new Set() : await loadUnsubscribed(RESEND_API_KEY);
  const prefs = prefsHelpers();
  if (!DRY_RUN && (!prefs.topicId || !prefs.settingsUrl)) {
    // Every send needs its opt-out (Resend topic + signed settings link, BRO-9315).
    const msg = 'Show updates: email settings helpers (src/lib/email-topics.js, email-prefs-token.js) missing; refusing to send without an opt-out.';
    console.error(msg);
    await sendAlert({ title: 'Show updates email not sent', description: msg, severity: 'error' });
    process.exit(1);
  }

  const checkpoint = loadJSON(CHECKPOINT_PATH);
  const sent = new Set(checkpoint?.sent || []);
  const alreadyHad = [];

  // Build one email per reader.
  const queue = [];
  const readersPerShow = {};
  let skippedUnsub = 0;
  for (const [key, reader] of readers) {
    if (only && key !== only) continue;
    if (unsubscribed.has(key)) { skippedUnsub++; continue; }
    const items = [];
    for (const [showId, source] of reader.shows) {
      const news = readerNews(digest.changes[showId]);
      const show = showsMap.get(showId);
      if (!news.length || !show) continue;
      const st = state[showId] || {};
      const item = { show, changes: news, source, score: st.score ?? null, audienceGrade: st.audienceGradeNow ?? st.audienceGrade ?? null };
      if (sent.has(itemKey(reader.email, item))) { alreadyHad.push(showId); continue; }
      items.push(item);
    }
    if (!items.length) continue;
    for (const i of items) readersPerShow[i.show.id] = (readersPerShow[i.show.id] || 0) + 1;
    queue.push({ email: reader.email, items });
  }
  // Biggest news first, so a run that hits the cap sends what matters most.
  queue.sort((a, b) => b.items.length - a.items.length);

  console.log(`Emails this run: ${queue.length} readers, ${Object.keys(readersPerShow).length} shows with news, ${skippedUnsub} unsubscribed readers skipped`);

  const sentPerShow = {};
  let sentCount = 0;
  let errors = 0;

  if (previewDir) fs.mkdirSync(previewDir, { recursive: true });

  for (const { email, items } of queue) {
    const keyStr = itemKey(email, { show: { id: 'email' }, changes: items.flatMap(i => i.changes) });
    const { subject, html, text, market } = buildShowUpdatesEmail(items, {
      email,
      settingsUrl: prefs.settingsUrl ? prefs.settingsUrl(email) : null,
      unfollowUrlFor: (show) => buildUnfollowUrl(show.id, show.title, email),
    });

    if (DRY_RUN) {
      console.log(`  [${SHOW_UPDATES_SEND_ENABLED ? 'DRY' : 'OFF'}] ${mask(email)}: "${subject}" (${items.length} show${items.length === 1 ? '' : 's'}: ${items.map(i => i.show.id).join(', ')})`);
      if (previewDir) fs.writeFileSync(path.join(previewDir, `${crypto.createHash('sha1').update(email).digest('hex').slice(0, 8)}.html`), html);
      continue;
    }
    if (sentCount >= MAX_SENDS_PER_RUN) { console.log(`Cap of ${MAX_SENDS_PER_RUN} reached; the rest stay for next run.`); break; }

    const body = {
      from: buildFromAddress(market),
      reply_to: buildReplyToAddress(),
      to: [email],
      subject,
      html,
      text,
      tags: [{ name: 'category', value: 'show_updates' }],
    };
    if (prefs.topicId) body.topic_id = prefs.topicId;
    if (prefs.oneClickUrl) {
      body.headers = {
        'List-Unsubscribe': `<${prefs.oneClickUrl(email)}>`,
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      };
    }
    try {
      await postJSON('https://api.resend.com/emails', body, { Authorization: `Bearer ${RESEND_API_KEY}`, 'Idempotency-Key': keyStr.slice(0, 256) });
      sentCount++;
      for (const i of items) { sent.add(itemKey(email, i)); sentPerShow[i.show.id] = (sentPerShow[i.show.id] || 0) + 1; }
      console.log(`  Sent ${mask(email)} (${sentCount}/${Math.min(queue.length, MAX_SENDS_PER_RUN)})`);
      fs.writeFileSync(CHECKPOINT_PATH, JSON.stringify({ sent: [...sent], timestamp: new Date().toISOString() }, null, 2));
      await sleep(250);
    } catch (err) {
      errors++;
      console.error(`  ERROR sending to ${mask(email)}: ${err.message}`);
      if (errors >= 5) {
        await sendAlert({ title: 'Show updates email: send errors', description: `${errors} errors. Aborting. Last: ${err.message}`, severity: 'error' });
        break;
      }
    }
  }

  if (LOOK_ONLY) { console.log('\nLook only. Digest left as it is.'); return; }
  if (DRY_RUN) {
    // Switched off: this week's news is reported above and then cleared, all
    // of it (also shows whose readers all unsubscribed), so switching on
    // starts from that week's news.
    const cleared = Object.keys(digest.changes).length;
    digest.changes = {};
    fs.writeFileSync(DIGEST_PATH, JSON.stringify(digest, null, 2));
    console.log(`\nSwitched off: cleared this week's news for ${cleared} shows (nothing sent).`);
    return;
  }

  fs.writeFileSync(CHECKPOINT_PATH, JSON.stringify({ sent: [...sent], timestamp: sentCount ? new Date().toISOString() : (checkpoint?.timestamp || null) }, null, 2));
  console.log(`\nDone: ${sentCount} sent, ${errors} errors`);

  const { delivered, allDelivered } = recordSend(digest, { readersPerShow, sentPerShow, alreadyHad, sentCount });
  fs.writeFileSync(DIGEST_PATH, JSON.stringify(digest, null, 2));
  console.log(`Removed ${delivered.length} delivered shows from the digest; ${Object.keys(digest.changes).length} still pending`);

  if (errors === 0 && allDelivered) {
    try { fs.unlinkSync(CHECKPOINT_PATH); } catch { /* ok */ }
  }
}

if (require.main === module) {
  main().catch(err => {
    console.error('Fatal error:', err.message);
    process.exit(1);
  });
}

module.exports = { prefsHelpers, SHOW_UPDATES_SEND_ENABLED };
