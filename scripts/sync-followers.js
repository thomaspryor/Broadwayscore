#!/usr/bin/env node
/**
 * sync-followers.js
 *
 * Fetches Formspree submissions from two separate forms:
 *   1. Follow form (FORMSPREE_FOLLOW_FORM_ID) — per-show follow/unfollow
 *   2. Subscriber form (FORMSPREE_SUBSCRIBER_FORM_ID) — general subscribe/unsubscribe
 *
 * Builds/updates data/followers.json and data/subscribers.json.
 *
 * Usage: node scripts/sync-followers.js [--dry-run]
 *
 * Env: FORMSPREE_TOKEN, FORMSPREE_FOLLOW_FORM_ID, FORMSPREE_SUBSCRIBER_FORM_ID
 */

const fs = require('fs');
const path = require('path');
const https = require('https');

const FOLLOWERS_PATH = path.join(__dirname, '..', 'data', 'followers.json');
const SUBSCRIBERS_PATH = path.join(__dirname, '..', 'data', 'subscribers.json');
const SUBSCRIBERS_WESTEND_PATH = path.join(__dirname, '..', 'data', 'subscribers-westend.json');
const DRY_RUN = process.argv.includes('--dry-run');
// --full re-pulls ALL Formspree submissions (ignores the persisted lastSynced),
// so historical signups that predate the current lastSynced are recovered — e.g.
// subscribers stranded when the local accumulator was reset or when a form's
// audience routing was wrong pre-fix. Safe: the WE audience sync is additive
// (removeSet=null); Broadway only removes explicit cross-market strays.
const FULL_RESYNC = process.argv.includes('--full') || process.argv.includes('--full-resync');
if (FULL_RESYNC) console.log('** FULL RESYNC — ignoring lastSynced, pulling all-time Formspree submissions **');

function loadFollowers() {
  try {
    return JSON.parse(fs.readFileSync(FOLLOWERS_PATH, 'utf8'));
  } catch {
    return { _meta: { lastSynced: null, totalFollowers: 0 }, followers: {} };
  }
}

function saveFollowers(data, lastSynced) {
  // Count total unique emails
  const allEmails = new Set();
  for (const emails of Object.values(data.followers)) {
    for (const e of emails) allEmails.add(e);
  }
  data._meta.totalFollowers = allEmails.size;
  data._meta.lastSynced = lastSynced;

  fs.writeFileSync(FOLLOWERS_PATH, JSON.stringify(data, null, 2));
  console.log(`Saved ${allEmails.size} unique followers across ${Object.keys(data.followers).length} shows`);
}

function fetchJSON(url, headers) {
  return new Promise((resolve, reject) => {
    const urlObj = new URL(url);
    const options = {
      hostname: urlObj.hostname,
      path: urlObj.pathname + urlObj.search,
      method: 'GET',
      headers: { ...headers, 'Accept': 'application/json' },
    };

    const req = https.request(options, (res) => {
      let body = '';
      res.on('data', (chunk) => body += chunk);
      res.on('error', reject);
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          try {
            resolve(JSON.parse(body));
          } catch (e) {
            reject(new Error(`JSON parse error: ${e.message}`));
          }
        } else {
          const err = new Error(`HTTP ${res.statusCode}: ${body.slice(0, 200)}`);
          err.status = res.statusCode;
          reject(err);
        }
      });
    });
    req.setTimeout(60000, () => req.destroy(new Error('request timed out after 60s idle')));
    req.on('error', reject);
    req.end();
  });
}

const { certainEmailFix, isFakeEmail } = require('../src/lib/email-typo');

/**
 * BRO-9313: fix certain typos (gmail.con -> gmail.com) so the reader gets their
 * email, and drop test or fake addresses that bounce every send. Mutates the
 * set; returns the lowercased originals that left it, so the Resend sync can
 * delete those contacts (it otherwise never touches an existing one).
 */
function cleanSubscriberSet(set, label) {
  const dropped = new Set();
  for (const email of Array.from(set)) {
    const lower = email.toLowerCase();
    if (isFakeEmail(lower)) {
      set.delete(email); dropped.add(lower);
      console.log(`  - ${label}: ${maskEmail(email)} (test or fake address, removed)`);
      continue;
    }
    const fixed = certainEmailFix(lower);
    if (fixed && fixed !== lower) {
      set.delete(email); dropped.add(lower); set.add(fixed);
      console.log(`  ~ ${label}: ${maskEmail(email)} -> ${maskEmail(fixed)} (typo fixed)`);
    }
  }
  return dropped;
}

/**
 * BRO-9313: which existing audience contacts to clean up, judged from Resend
 * itself on every run (so a failed DELETE is retried the next day).
 * - test or fake contacts leave the audience;
 * - a subscribed contact with a certain typo leaves it (the list adds the fix);
 * - an UNSUBSCRIBED typo contact stays, and its corrected address is never
 *   added, so fixing a typo can't sign someone back up who opted out.
 * @param {{email:string, unsubscribed?:boolean}[]} contacts
 * @returns {{ remove: Set<string>, skipAdd: Set<string> }} lowercased emails
 */
function planAudienceCleanup(contacts) {
  const remove = new Set();
  const skipAdd = new Set();
  for (const c of contacts || []) {
    const email = String(c.email || '').toLowerCase();
    if (!email) continue;
    if (isFakeEmail(email)) { remove.add(email); continue; }
    const fixed = certainEmailFix(email);
    if (!fixed || fixed === email) continue;
    if (c.unsubscribed) skipAdd.add(fixed);
    else remove.add(email);
  }
  return { remove, skipAdd };
}

/** Unsubscribe that also matches the corrected form of a typo'd address. */
function unsubscribeFrom(set, email) {
  let hit = false;
  for (const e of new Set([email, certainEmailFix(email)].filter(Boolean))) {
    if (set.has(e)) { set.delete(e); hit = true; }
  }
  return hit;
}

/** Lowercased email of every account (they get the account welcome instead). */
async function fetchAccountEmails() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error('Supabase env missing');
  const out = new Set();
  for (let page = 1; page <= 1000; page++) {
    const r = await fetchJSON(`${url}/auth/v1/admin/users?page=${page}&per_page=200`, { apikey: key, Authorization: `Bearer ${key}` });
    const users = Array.isArray(r) ? r : (r.users || []);
    if (!users.length) return out;
    for (const u of users) if (u && u.email) out.add(String(u.email).toLowerCase());
  }
  throw new Error('more than 200k accounts: raise the page cap');
}

/** Top show per market for the welcome's "somewhere to start" line; null when the data can't be read. */
async function loadTopShows() {
  const lw = require('./lib/list-welcome');
  try {
    const mobile = await fetchJSON('https://broadwayscorecard.com/data/mobile-shows.json', {});
    const showsFile = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'shows.json'), 'utf8'));
    const arr = Array.isArray(showsFile) ? showsFile : showsFile.shows;
    const cat = new Map(arr.map(sh => [sh.id, sh.category]));
    return { broadway: lw.pickTopShow(mobile.shows, cat, 'broadway'), 'west-end': lw.pickTopShow(mobile.shows, cat, 'west-end') };
  } catch (err) {
    console.error(`  List welcome: no top show (${err.message}); sending without that line`);
    return { broadway: null, 'west-end': null };
  }
}

/** Addresses that already got the list welcome, from Resend's own send log (survives a lost subscribers.json). */
async function fetchRecentlyWelcomed(resendApiKey, sinceMs, subjectPrefix) {
  const out = new Set();
  let after = null;
  for (let page = 0; page < 100; page++) {
    const r = await fetchJSON(`https://api.resend.com/emails?limit=100${after ? `&after=${encodeURIComponent(after)}` : ''}`, { Authorization: `Bearer ${resendApiKey}` });
    const rows = r.data || [];
    for (const e of rows) {
      if (String(e.subject || '').startsWith(subjectPrefix)) for (const to of [].concat(e.to || [])) out.add(String(to).toLowerCase());
    }
    const last = rows[rows.length - 1];
    if (!r.has_more || !last || Date.parse(last.created_at) < sinceMs) return out;
    after = last.id;
    await delay(300);
  }
  throw new Error('Resend send log longer than 100 pages in the window: raise the cap');
}

/**
 * BRO-9313: the one-time welcome for people who joined the list without an
 * account. Runs only in the daily sync (REQUIRE_MONEY_IMPORT=1 marks it, with
 * the Supabase env); other callers of this script skip it quietly. Reads the
 * last 72h of sign-ups itself (not this run's watermark slice), so a failed
 * send or a missed run is retried next time. Never sends twice: the welcomed
 * set (saved after every send) plus Resend's own send log, plus a per-address
 * Idempotency-Key. Skips anyone unsubscribed in Resend.
 */
async function sendListWelcomes({ forms, onListByMarket, unsubscribed, resendApiKey }) {
  const lw = require('./lib/list-welcome');
  const welcome = require('./lib/welcome-email');
  const previewArg = process.argv.find(a => a.startsWith('--preview-list-welcome-since='));
  const sendFrom = (DRY_RUN && previewArg) ? previewArg.split('=')[1] : lw.LIST_WELCOME_SEND_FROM;
  if (!sendFrom) { console.log('\nList welcome: off (LIST_WELCOME_SEND_FROM is null)'); return; }
  const dailyJob = process.env.REQUIRE_MONEY_IMPORT === '1';
  if (!dailyJob && !DRY_RUN) { console.log('\nList welcome: runs in the daily sync only'); return; }
  if (!resendApiKey && !DRY_RUN) { console.error('\nList welcome skipped: no RESEND_API_KEY'); process.exitCode = 1; return; }

  const now = new Date();
  const since = new Date(Math.max(Date.parse(sendFrom), now.getTime() - lw.MAX_SIGNUP_AGE_HOURS * 3600 * 1000)).toISOString();
  const submissions = [];
  for (const f of forms) {
    if (!f.formId || !f.token) continue;
    const got = await fetchAllSubmissions(f.formId, f.token, since);
    if (!got || !got.complete) {
      console.error(`\nList welcome skipped: could not read the ${f.market} sign-ups`);
      if (!DRY_RUN) process.exitCode = 1;
      return;
    }
    for (const sub of got.items) submissions.push(f.market === 'west-end' ? { ...sub, market: 'west-end' } : sub);
  }
  // Oldest first, so a later unsubscribe is seen after the subscribe.
  submissions.sort((a, b) => Date.parse(a._date || 0) - Date.parse(b._date || 0));

  let accountEmails;
  try {
    accountEmails = await fetchAccountEmails();
  } catch (err) {
    console.error(`\nList welcome skipped: could not read accounts (${err.message})`);
    if (!DRY_RUN) process.exitCode = 1;
    return;
  }
  const welcomed = new Set(readCityState().listWelcomed || []);
  if (resendApiKey) {
    try {
      for (const e of await fetchRecentlyWelcomed(resendApiKey, Date.parse(since) - 86400000, lw.SUBJECT_PREFIX)) welcomed.add(lw.welcomeKey(e));
    } catch (err) {
      console.error(`\nList welcome skipped: could not read Resend's send log (${err.message})`);
      if (!DRY_RUN) process.exitCode = 1;
      return;
    }
  }
  const plan = lw.planListWelcomes({ submissions, sendFrom, now, welcomed, onListByMarket, accountEmails, unsubscribed, isTest: isTestEmail });
  console.log(`\nList welcome: ${plan.length} to send (${submissions.length} sign-ups since ${since}; accounts and unsubscribes skipped)`);
  if (!plan.length || DRY_RUN) return;

  const saveWelcomed = () => {
    const file = JSON.parse(fs.readFileSync(SUBSCRIBERS_PATH, 'utf8'));
    file.listWelcomed = Array.from(new Set([...(file.listWelcomed || []), ...welcomed])).sort();
    fs.writeFileSync(SUBSCRIBERS_PATH, JSON.stringify(file, null, 2));
  };
  const { buildFromAddress, buildReplyToAddress } = require('./lib/email-templates');
  const top = await loadTopShows();
  let sent = 0, errors = 0;
  for (const w of plan) {
    const westEndOnly = w.markets.length === 1 && w.markets[0] === 'west-end';
    const mail = lw.buildListWelcomeEmail({ ...w, topShow: top[westEndOnly ? 'west-end' : 'broadway'] });
    if (mail.problems.length) { errors++; console.error(`  List welcome held for ${maskEmail(w.email)}: ${mail.problems.join(', ')}`); continue; }
    let outcome;
    try {
      await postJSON('https://api.resend.com/emails', {
        from: buildFromAddress(westEndOnly ? 'west-end' : 'broadway'),
        reply_to: buildReplyToAddress(),
        to: [w.email],
        subject: mail.subject,
        html: mail.html,
        text: mail.text,
        tags: [{ name: 'category', value: 'list_welcome' }],
      }, { Authorization: `Bearer ${resendApiKey}`, 'Idempotency-Key': lw.idempotencyKeyFor(w.email) });
      outcome = 'sent';
    } catch (err) {
      outcome = welcome.resendOutcome(err.status || 0, err.message);
      if (outcome !== 'sent') {
        errors++;
        if (errors <= 3) console.error(`  List welcome not sent to ${maskEmail(w.email)} (${outcome}): ${welcome.redactEmails(String(err.message)).slice(0, 120)}`);
        if (outcome === 'halt') break;
      }
    }
    if (outcome === 'sent') {
      welcomed.add(lw.welcomeKey(w.email)); sent++;
      try { saveWelcomed(); } catch (err) { console.error(`  List welcome: could not save the welcomed set (${err.message})`); process.exitCode = 1; break; }
    }
    await delay(600);
  }
  console.log(`  List welcome: ${sent} sent${errors ? `, ${errors} not sent (retried next run within ${lw.MAX_SIGNUP_AGE_HOURS}h)` : ''}`);
  if (errors) process.exitCode = 1;
}

function isValidEmail(email) {
  return typeof email === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

// Test/QA addresses that must never reach a subscriber list or Resend audience.
// They land in the owner's inbox (+test aliases) or bounce (example.com), and
// inflate audience counts + skew open/click stats. Precise patterns only — a real
// subscriber using plus-addressing to TAG their signup (e.g.
// josephmagic+broadwayscorecard@gmail.com) must NOT be filtered.
function isTestEmail(email) {
  if (typeof email !== 'string') return false;
  const [localPart = '', domain = ''] = email.toLowerCase().trim().split('@');
  if (domain === 'example.com' || domain === 'example.org' || domain === 'example.net') return true;
  if (localPart.includes('+test')) return true;   // owner +test / +testing aliases
  if (/^test[-.]/.test(localPart) || localPart === 'test') return true; // test-we-subscriber, test-probe-…
  return false;
}

/**
 * Every submission since `sinceDate`, newest first, as { items, complete }, or
 * null when the very first page failed. `complete` is false when a later page
 * failed: Formspree pages newest-first, so a partial result is missing the
 * OLDEST submissions, and the sync watermark must not move past them
 * (nextSyncWatermark).
 */
async function fetchAllSubmissions(formId, token, sinceDate) {
  const submissions = [];
  let complete = true;
  let offset = 0;
  const limit = 100;

  while (true) {
    let url = `https://formspree.io/api/0/forms/${formId}/submissions?limit=${limit}&offset=${offset}`;
    if (sinceDate) {
      url += `&since=${encodeURIComponent(sinceDate)}`;
    }

    let result;
    try {
      result = await fetchJSON(url, { 'Authorization': `Bearer ${token}` });
    } catch (err) {
      console.error(`  Error fetching from ${formId}: ${err.message}`);
      if (offset === 0) return null; // Total failure
      console.error('  Aborting pagination — retaining partial results (watermark will not advance)');
      complete = false;
      break;
    }

    const items = result.submissions || result;
    if (!Array.isArray(items) || items.length === 0) break;

    submissions.push(...items);
    console.log(`  Fetched ${items.length} submissions (offset ${offset})`);

    if (items.length < limit) break;
    offset += limit;
  }

  return { items: submissions, complete };
}

// BRO-3514: the sync watermark (`_meta.lastSynced`, the next run's `since`)
// used to be stamped at SAVE time. A signup that arrived between this run's
// fetch and its save was never fetched by anyone again, and when two
// workflows (sync-followers, send-follow-notifications, opening-night-
// broadcast; separate concurrency groups) raced, the losing run's file could
// carry a lastSynced later than signups only it had fetched. Stamping the
// fetch START, minus an overlap, makes any lost window re-fetch next run.
// The overlap covers Formspree's `since` inclusivity and runner/server clock
// skew (neither is documented); re-processing it is idempotent because
// follow/unfollow and subscribe/unsubscribe replay in order onto sets.
const SYNC_WATERMARK_OVERLAP_MS = 10 * 60_000;

/** Next `lastSynced`: fetch start minus the overlap, or `prev` unchanged when
 * the fetch failed or was partial (its missing pages are the oldest ones). */
function nextSyncWatermark(prev, fetchStartedAtMs, fetched) {
  if (!fetched || fetched.complete !== true) return prev || null;
  return new Date(fetchStartedAtMs - SYNC_WATERMARK_OVERLAP_MS).toISOString();
}

function httpJSON(method, url, body, headers) {
  return new Promise((resolve, reject) => {
    const urlObj = new URL(url);
    const data = JSON.stringify(body);
    const options = {
      hostname: urlObj.hostname,
      path: urlObj.pathname + urlObj.search,
      method,
      headers: { ...headers, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
    };

    const req = https.request(options, (res) => {
      let respBody = '';
      res.on('data', (chunk) => respBody += chunk);
      res.on('error', reject);
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          try { resolve(JSON.parse(respBody)); } catch { resolve(respBody); }
        } else {
          const err = new Error(`HTTP ${res.statusCode}: ${respBody.slice(0, 200)}`);
          err.status = res.statusCode;
          reject(err);
        }
      });
    });
    req.setTimeout(60000, () => req.destroy(new Error('request timed out after 60s idle')));
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

function postJSON(url, body, headers) { return httpJSON('POST', url, body, headers); }
function patchJSON(url, body, headers) { return httpJSON('PATCH', url, body, headers); }
const delay = (ms) => new Promise(r => setTimeout(r, ms));
const CITY_PASS_MIN_INTERVAL_MS = 20 * 60 * 60 * 1000;
const maskEmail = (e) => e.replace(/(.{2}).*(@.*)/, '$1***$2');

// BRO-6929: city tags live in subscribers.json next to the list. `cities` is
// email -> every hub city that person signed up from; `cityPushed` is email ->
// the value last written to the Resend `city` contact property. The normal list
// rewrite must carry both through or the next run would re-push everything.
function readCityState() {
  try {
    const prev = JSON.parse(fs.readFileSync(SUBSCRIBERS_PATH, 'utf8'));
    const out = {};
    if (prev.cities) out.cities = prev.cities;
    if (prev.cityPushed) out.cityPushed = prev.cityPushed;
    if (prev.cityTaggedAt) out.cityTaggedAt = prev.cityTaggedAt;
    if (Array.isArray(prev.moneyImported)) out.moneyImported = prev.moneyImported;
    if (Array.isArray(prev.listWelcomed)) out.listWelcomed = prev.listWelcomed;
    return out;
  } catch { return {}; }
}

/**
 * Tag Broadway subscribers by the city page they signed up from, over the
 * FULL submission history every run (cheap, idempotent, self-healing), then
 * set the Resend `city` contact property. Read-only on the lists themselves.
 * Never throws: city tagging must not break the subscriber sync.
 */
async function syncCityTags({ subscribersList, followFormId, followToken, subscriberFormId, subscriberToken, resendApiKey }) {
  try {
    const tagsLib = require('./lib/signup-city-tags');
    // The full-history pass is only needed about daily; the hourly
    // opening-night-broadcast runs call this script too and must stay short.
    const last = Date.parse(readCityState().cityTaggedAt || '') || 0;
    if (!FULL_RESYNC && Date.now() - last < CITY_PASS_MIN_INTERVAL_MS) {
      console.log('\nCity tagging ran recently, skipping this run');
      return;
    }
    console.log('\nTagging subscribers by signup city (full submission history)...');
    const shows = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'shows.json'), 'utf8'));
    const ctx = tagsLib.buildCityContext(Array.isArray(shows) ? shows : shows.shows, tagsLib.loadHubKeys());

    const submissions = [];
    let complete = true;
    for (const [formId, token, label] of [
      [subscriberFormId, subscriberToken, 'subscriber'],
      [followFormId, followToken, 'follow'],
    ]) {
      if (!formId || !token) continue;
      const res = await fetchAllSubmissions(formId, token, null);
      if (!res || !res.complete) { complete = false; console.log(`  City pass: ${label} form fetch incomplete`); }
      if (res && res.items) submissions.push(...res.items);
    }
    if (!complete || submissions.length === 0) {
      console.log('  Skipping city tagging this run (incomplete or empty fetch)');
      return;
    }

    // Order does not matter across forms for the set of cities; "latest" is by
    // each form's own order, so sort the merged list newest-first by timestamp.
    const when = (s) => Date.parse(s.created_at || s._date || s.submitted_at || '') || 0;
    submissions.sort((a, b) => when(b) - when(a));

    const onList = new Set(subscribersList.map((e) => e.toLowerCase()));
    const all = tagsLib.buildCityTags(submissions, ctx, isTestEmail);
    const tags = new Map([...all].filter(([email]) => onList.has(email)));
    const summary = tagsLib.summarizeCityTags(tags);
    console.log(`  City tags: ${summary.people} subscribers tagged; by city: ${JSON.stringify(summary.byCity)}`);

    const state = readCityState();
    const cities = {};
    for (const [email, v] of tags) cities[email] = v.cities;
    state.cities = cities;
    state.cityPushed = state.cityPushed || {};

    if (!DRY_RUN && resendApiKey) {
      const auth = { 'Authorization': `Bearer ${resendApiKey}` };
      const stats = await tagsLib.pushCitiesToResend({
        tags,
        pushed: state.cityPushed,
        http: (method, url, body) => (method === 'GET' ? fetchJSON(url, auth) : httpJSON(method, url, body, auth)),
        delay,
        log: (m) => console.log(m),
      });
      console.log(`  Resend city property: ${stats.set} set, ${stats.unchanged} unchanged, ${stats.cleared} cleared, ${stats.notInResend} not in Resend, ${stats.errors} errors${stats.propertyCreated ? ' (property created)' : ''}`);
    } else if (!resendApiKey) {
      for (const email of Object.keys(state.cityPushed)) if (!tags.has(email)) delete state.cityPushed[email];
      console.log('  Skipping Resend city property (no RESEND_API_KEY)');
    }

    if (!DRY_RUN) {
      const file = JSON.parse(fs.readFileSync(SUBSCRIBERS_PATH, 'utf8'));
      file.cities = state.cities;
      file.cityPushed = state.cityPushed;
      file.cityTaggedAt = new Date().toISOString();
      fs.writeFileSync(SUBSCRIBERS_PATH, JSON.stringify(file, null, 2));
      console.log(`  Saved city tags for ${Object.keys(cities).length} subscribers`);
    }
  } catch (err) {
    console.error(`  City tagging failed (sync continues): ${err.message}`);
  }
}

/**
 * Sync a subscriber list into a Resend audience: add missing contacts, and
 * optionally remove "stray" emails that no longer belong (e.g. WE-only emails
 * that an earlier single-audience sync merged into the Broadway audience).
 * Existing contacts are left untouched so deliberate unsubscribes are preserved.
 *
 * @param {string} audienceId   Resend audience id
 * @param {string} label        Human label for logs (e.g. 'Broadway', 'West End')
 * @param {string[]} desiredList Emails that SHOULD be in this audience
 * @param {Set<string>|null} removeSet Lowercased emails to remove if present (null = no removals)
 * @param {string} resendApiKey
 */
async function syncResendAudience(audienceId, label, desiredList, removeSet, resendApiKey) {
  console.log(`\n  Syncing ${label} subscribers to Resend audience ${audienceId}...`);

  const existing = new Set();
  const unsubscribed = new Set();
  let cleanup = { remove: new Set(), skipAdd: new Set() };
  try {
    const result = await fetchJSON(`https://api.resend.com/audiences/${audienceId}/contacts`, {
      'Authorization': `Bearer ${resendApiKey}`,
    });
    for (const c of (result.data || [])) {
      existing.add(c.email.toLowerCase());
      if (c.unsubscribed) unsubscribed.add(c.email.toLowerCase());
    }
    cleanup = planAudienceCleanup(result.data || []);
    console.log(`  Found ${existing.size} existing ${label} Resend contacts`);
  } catch (err) {
    console.error(`  Error fetching ${label} Resend contacts: ${err.message}`);
    return null;
  }

  // Add missing subscribers
  const toAdd = desiredList.filter(e => !existing.has(e.toLowerCase()) && !cleanup.skipAdd.has(e.toLowerCase()));
  if (cleanup.skipAdd.size) console.log(`  ${cleanup.skipAdd.size} corrected address(es) not added: the typo'd contact had unsubscribed`);
  let added = 0, addErrors = 0;
  for (const email of toAdd) {
    try {
      await postJSON(`https://api.resend.com/audiences/${audienceId}/contacts`, {
        email,
        unsubscribed: false,
      }, { 'Authorization': `Bearer ${resendApiKey}` });
      added++;
    } catch (err) {
      addErrors++;
      if (addErrors <= 3) console.error(`  Error adding ${maskEmail(email)}: ${err.message}`);
    }
    await delay(200); // Rate limit
  }

  // Remove strays that shouldn't be in this audience (e.g. WE-only from Broadway)
  let removed = 0, removeErrors = 0;
  const desired = new Set(desiredList.map(e => e.toLowerCase()));
  const toRemove = new Set([...(removeSet || []), ...[...cleanup.remove].filter(e => !desired.has(e))]);
  if (toRemove.size > 0) {
    for (const email of existing) {
      if (!toRemove.has(email)) continue;
      try {
        await httpJSON('DELETE',
          `https://api.resend.com/audiences/${audienceId}/contacts/${encodeURIComponent(email)}`,
          {}, { 'Authorization': `Bearer ${resendApiKey}` });
        removed++;
        console.log(`  - Removed ${maskEmail(email)} from ${label} audience (other market, typo or test address)`);
      } catch (err) {
        removeErrors++;
        if (removeErrors <= 3) console.error(`  Error removing ${maskEmail(email)}: ${err.message}`);
      }
      await delay(200); // Rate limit
    }
  }

  const errs = addErrors + removeErrors;
  console.log(`  ${label} Resend sync: ${added} added, ${removed} removed${errs > 0 ? `, ${errs} errors` : ''}`);
  return { unsubscribed };
}

/**
 * Sync a subscriber list into Buttondown.
 * Upserts all active subscribers. Marks removed ones as unsubscribed.
 * Tags are used to distinguish Broadway vs West End subscribers in the single newsletter.
 */
async function syncButtondownContacts(subscribers, tags, listName, buttondownApiKey, protectedEmails) {
  if (!buttondownApiKey) {
    console.log(`  Skipping Buttondown sync for ${listName} (no BUTTONDOWN_API_KEY)`);
    return;
  }

  console.log(`\n  Syncing ${subscribers.length} subscribers to Buttondown (${listName})...`);

  // Fetch all existing Buttondown subscribers (paginated, 1-indexed)
  const existingContacts = new Map(); // email → { id, type }
  let page = 1;
  while (true) {
    try {
      const result = await fetchJSON(`https://api.buttondown.com/v1/subscribers?page=${page}`, {
        'Authorization': `Token ${buttondownApiKey}`,
      });
      const batch = result.results || [];
      for (const c of batch) {
        existingContacts.set(c.email_address.toLowerCase(), { id: c.id, type: c.type, tags: c.tags || [] });
      }
      if (!result.next || batch.length === 0) break;
      page++;
    } catch (err) {
      console.error(`  Error fetching Buttondown subscribers: ${err.message}`);
      return;
    }
  }

  console.log(`  Found ${existingContacts.size} existing contacts in Buttondown`);

  const subscriberSet = new Set(subscribers.map(e => e.toLowerCase()));
  let created = 0, activated = 0, unsubscribed = 0, errors = 0;

  // Upsert active subscribers
  for (const email of subscribers) {
    const emailLower = email.toLowerCase();
    const existing = existingContacts.get(emailLower);

    if (existing && existing.type === 'regular') continue; // Already active, skip

    try {
      if (existing && existing.type === 'unsubscribed') {
        // Re-activate unsubscribed contact
        await patchJSON(`https://api.buttondown.com/v1/subscribers/${existing.id}`, {
          type: 'regular',
          tags,
        }, { 'Authorization': `Token ${buttondownApiKey}` });
        activated++;
      } else if (existing && existing.type === 'unactivated') {
        // Firewall-flagged — patch to regular (no confirmation email sent)
        await patchJSON(`https://api.buttondown.com/v1/subscribers/${existing.id}`, {
          type: 'regular',
          tags,
        }, { 'Authorization': `Token ${buttondownApiKey}` });
        activated++;
      } else if (!existing) {
        // New subscriber — create with double_opt_in: false (boolean, not string)
        const result = await postJSON('https://api.buttondown.com/v1/subscribers', {
          email_address: emailLower,
          double_opt_in: false,
          tags,
        }, { 'Authorization': `Token ${buttondownApiKey}` });
        // If firewall flagged it as "unactivated", patch to regular immediately
        if (result.type === 'unactivated') {
          await patchJSON(`https://api.buttondown.com/v1/subscribers/${result.id}`, {
            type: 'regular',
          }, { 'Authorization': `Token ${buttondownApiKey}` });
        }
        created++;
      }
    } catch (err) {
      errors++;
      if (errors <= 3) console.error(`  Error upserting ${email.replace(/(.{2}).*(@.*)/, '$1***$2')}: ${err.message}`);
    }
    await delay(300); // Buttondown rate limit
  }

  // Mark removed subscribers as unsubscribed in Buttondown
  // Skip emails that belong to another market's subscriber list (protectedEmails)
  const _protected = protectedEmails ? new Set([...protectedEmails].map(e => e.toLowerCase())) : new Set();
  for (const [email, contact] of existingContacts) {
    if (!subscriberSet.has(email) && !_protected.has(email) && contact.type === 'regular') {
      try {
        await patchJSON(`https://api.buttondown.com/v1/subscribers/${contact.id}`, {
          type: 'unsubscribed',
        }, { 'Authorization': `Token ${buttondownApiKey}` });
        unsubscribed++;
      } catch (err) {
        errors++;
        if (errors <= 3) console.error(`  Error unsubscribing ${email.replace(/(.{2}).*(@.*)/, '$1***$2')}: ${err.message}`);
      }
      await delay(300);
    }
  }

  console.log(`  Buttondown sync (${listName}): ${created} created, ${activated} activated, ${unsubscribed} unsubscribed${errors > 0 ? `, ${errors} errors` : ''}`);
}

async function main() {
  const followFormId = process.env.FORMSPREE_FOLLOW_FORM_ID;
  const subscriberFormId = process.env.FORMSPREE_SUBSCRIBER_FORM_ID;
  const followToken = process.env.FORMSPREE_FOLLOW_API_KEY || process.env.FORMSPREE_TOKEN;
  const subscriberToken = process.env.FORMSPREE_SUBSCRIBER_API_KEY || process.env.FORMSPREE_TOKEN;

  if (!followFormId && !subscriberFormId) {
    console.log('Missing both FORMSPREE_FOLLOW_FORM_ID and FORMSPREE_SUBSCRIBER_FORM_ID — skipping sync');
    process.exit(0);
  }

  if (DRY_RUN) console.log('(DRY RUN — no files will be written)\n');

  const data = loadFollowers();
  const existingCount = Object.values(data.followers).reduce((sum, arr) => sum + arr.length, 0);
  console.log(`Existing: ${existingCount} follow entries across ${Object.keys(data.followers).length} shows`);

  // --- 1. Fetch per-show follows from Follow form ---
  let added = 0;
  let removed = 0;
  let skippedDuplicate = 0;
  let skippedInvalid = 0;
  let followersWatermark = data._meta.lastSynced || null;

  if (followFormId && followToken) {
    console.log(`\nSyncing follows from form ${followFormId}...`);
    const followFetchStartedAt = Date.now();
    const followFetch = await fetchAllSubmissions(followFormId, followToken, FULL_RESYNC ? null : data._meta.lastSynced);
    followersWatermark = nextSyncWatermark(followersWatermark, followFetchStartedAt, followFetch);
    const followSubs = followFetch && followFetch.items;

    if (!followSubs) {
      console.log('Could not fetch follow form. If this is the first run, this is normal.');
    } else {
      // Formspree returns newest-first — reverse to process chronologically
      followSubs.reverse();
      console.log(`Follow submissions: ${followSubs.length}`);

      for (const sub of followSubs) {
        const email = (sub.email || sub._replyto || '').toLowerCase().trim();
        const showId = sub.showId;
        const action = (sub.action || 'follow').toLowerCase();

        // Object.hasOwn below: `constructor` or `__proto__` as a show id must not reach a built-in.
        if (!isValidEmail(email) || typeof showId !== 'string' || !/^[a-z0-9][a-z0-9-]{1,200}$/.test(showId) || showId in Object.prototype) {
          skippedInvalid++;
          continue;
        }

        if (action === 'unfollow') {
          if (data.followers[showId]) {
            const idx = data.followers[showId].indexOf(email);
            if (idx !== -1) {
              data.followers[showId].splice(idx, 1);
              removed++;
              console.log(`  - ${showId}: ${email.replace(/(.{2}).*(@.*)/, '$1***$2')} (unfollowed)`);
              if (data.followers[showId].length === 0) delete data.followers[showId];
            }
          }
          continue;
        }

        if (!data.followers[showId]) data.followers[showId] = [];
        if (data.followers[showId].includes(email)) {
          skippedDuplicate++;
          continue;
        }
        data.followers[showId].push(email);
        added++;
        console.log(`  + ${showId}: ${email.replace(/(.{2}).*(@.*)/, '$1***$2')}`);
      }
    }
  }

  console.log(`\nFollow results: ${added} added, ${removed} removed, ${skippedDuplicate} duplicates, ${skippedInvalid} invalid`);

  if (!DRY_RUN && (added > 0 || removed > 0)) {
    saveFollowers(data, followersWatermark);
  } else if (added === 0 && removed === 0) {
    console.log('No follow changes to save');
  }

  // --- 2. Fetch general subscribers from Subscriber form ---
  const generalSubscribers = new Set();
  try {
    const existing = JSON.parse(fs.readFileSync(SUBSCRIBERS_PATH, 'utf8'));
    if (existing.subscribers) {
      for (const e of existing.subscribers) generalSubscribers.add(e);
    }
  } catch { /* no existing file — start fresh */ }

  let subscribersAdded = 0;
  let subscribersRemoved = 0;
  let subscribersWatermark = null;
  try { subscribersWatermark = JSON.parse(fs.readFileSync(SUBSCRIBERS_PATH, 'utf8'))._meta?.lastSynced || null; } catch { /* first run */ }

  if (subscriberFormId && subscriberToken) {
    console.log(`\nSyncing subscribers from form ${subscriberFormId}...`);

    // Load subscriber-specific lastSynced (separate from follower sync)
    let subscriberLastSynced = null;
    try {
      const existing = JSON.parse(fs.readFileSync(SUBSCRIBERS_PATH, 'utf8'));
      subscriberLastSynced = existing._meta?.lastSynced || null;
    } catch { /* first run */ }

    const subFetchStartedAt = Date.now();
    const subFetch = await fetchAllSubmissions(subscriberFormId, subscriberToken, FULL_RESYNC ? null : subscriberLastSynced);
    subscribersWatermark = nextSyncWatermark(subscriberLastSynced, subFetchStartedAt, subFetch);
    const subSubs = subFetch && subFetch.items;

    if (!subSubs) {
      console.log('Could not fetch subscriber form. If this is the first run, this is normal.');
    } else {
      // Formspree returns newest-first — reverse to process chronologically
      subSubs.reverse();
      console.log(`Subscriber submissions: ${subSubs.length}`);

      for (const sub of subSubs) {
        const email = (sub.email || sub._replyto || '').toLowerCase().trim();
        const action = (sub.action || 'subscribe').toLowerCase();

        if (!isValidEmail(email)) continue;
        if (action === 'health-check') continue; // Skip canary submissions from check-formspree-health.js

        if (action === 'unsubscribe') {
          if (unsubscribeFrom(generalSubscribers, email)) {
            subscribersRemoved++;
            console.log(`  - subscriber: ${email.replace(/(.{2}).*(@.*)/, '$1***$2')} (unsubscribed)`);
          }
        } else {
          if (!generalSubscribers.has(email)) {
            generalSubscribers.add(email);
            subscribersAdded++;
            console.log(`  + subscriber: ${email.replace(/(.{2}).*(@.*)/, '$1***$2')}`);
          }
        }
      }
    }
  }

  console.log(`\nSubscriber results: ${subscribersAdded} subscribed, ${subscribersRemoved} unsubscribed, ${generalSubscribers.size} total`);

  // --- 2b. Profitability Scorecard sign-ups join the main list too (BRO-9174) ---
  // Each address is added once; the handled set lives in subscribers.json so a
  // later unsubscribe from the main list sticks. If that set is ever lost, the
  // backstop is Resend: syncResendAudience never touches an existing contact,
  // so anyone who unsubscribed there (footer link, bounce, complaint) stays
  // unsubscribed even if they reappear in this file. Missing Supabase env = skip.
  const cityState = readCityState();
  let moneyImported = cityState.moneyImported || [];
  try {
    const { planMoneyImports, fetchMoneySignups } = require('./lib/money-main-list');
    const moneyRows = await fetchMoneySignups({
      url: process.env.NEXT_PUBLIC_SUPABASE_URL,
      key: process.env.SUPABASE_SERVICE_ROLE_KEY,
    });
    if (!moneyRows) {
      // sync-followers.yml sets REQUIRE_MONEY_IMPORT: a missing secret there
      // must not pass as a quiet skip. Other callers have no Supabase env.
      if (process.env.REQUIRE_MONEY_IMPORT === '1') throw new Error('Supabase env missing');
      console.log('\nSkipping Scorecard sign-ups (no Supabase env)');
    } else {
      const plan = planMoneyImports(moneyRows, generalSubscribers, new Set(moneyImported), isTestEmail);
      for (const e of plan.toAdd) generalSubscribers.add(e);
      moneyImported = Array.from(new Set([...moneyImported, ...plan.markImported])).sort();
      const sk = plan.skipped;
      console.log(`\nScorecard sign-ups: ${moneyRows.length} rows, ${plan.toAdd.length} added to the main list, ${sk.alreadyOnList} already on it, ${sk.handledBefore} handled before, ${sk.unsubscribed} unsubscribed, ${sk.test} test, ${sk.invalid} invalid`);
    }
  } catch (err) {
    console.error(`\nScorecard sign-up import failed (main list unchanged by it): ${err.message}`);
    // Finish the rest of the sync, then fail the run so the miss is seen
    // (a rotated key would otherwise skip every import silently).
    process.exitCode = 1;
  }

  cleanSubscriberSet(generalSubscribers, 'subscriber');
  const subscribersList = Array.from(generalSubscribers).filter(e => !isTestEmail(e)).sort();
  if (!DRY_RUN) {
    const subscribersData = {
      _meta: {
        lastSynced: subscribersWatermark,
        totalSubscribers: subscribersList.length,
      },
      subscribers: subscribersList,
      ...cityState,
      ...(moneyImported.length ? { moneyImported } : {}),
    };
    fs.writeFileSync(SUBSCRIBERS_PATH, JSON.stringify(subscribersData, null, 2));
    console.log(`Saved ${subscribersList.length} subscribers to ${SUBSCRIBERS_PATH}`);
  } else {
    console.log(`(Dry run — would save ${generalSubscribers.size} subscribers)`);
  }

  // --- 3. Fetch West End subscribers from WE Subscriber form ---
  const weFormId = process.env.FORMSPREE_WESTEND_SUBSCRIBER_FORM_ID;
  const weToken = process.env.FORMSPREE_WESTEND_SUBSCRIBER_API_KEY || process.env.FORMSPREE_TOKEN;

  const weSubscribers = new Set();
  let weList = [];

  if (weFormId && weToken) {
    try {
      const existing = JSON.parse(fs.readFileSync(SUBSCRIBERS_WESTEND_PATH, 'utf8'));
      if (existing.subscribers) {
        for (const e of existing.subscribers) weSubscribers.add(e);
      }
    } catch { /* no existing file — start fresh */ }

    let weAdded = 0;
    let weRemoved = 0;

    console.log(`\nSyncing West End subscribers from form ${weFormId}...`);

    let weLastSynced = null;
    try {
      const existing = JSON.parse(fs.readFileSync(SUBSCRIBERS_WESTEND_PATH, 'utf8'));
      weLastSynced = existing._meta?.lastSynced || null;
    } catch { /* first run */ }

    const weFetchStartedAt = Date.now();
    const weFetch = await fetchAllSubmissions(weFormId, weToken, FULL_RESYNC ? null : weLastSynced);
    const weWatermark = nextSyncWatermark(weLastSynced, weFetchStartedAt, weFetch);
    const weSubs = weFetch && weFetch.items;

    if (!weSubs) {
      console.log('Could not fetch WE subscriber form. If this is the first run, this is normal.');
    } else {
      weSubs.reverse();
      console.log(`WE subscriber submissions: ${weSubs.length}`);

      for (const sub of weSubs) {
        const email = (sub.email || sub._replyto || '').toLowerCase().trim();
        const action = (sub.action || 'subscribe').toLowerCase();

        if (!isValidEmail(email)) continue;
        if (action === 'health-check') continue; // Skip canary submissions from check-formspree-health.js

        if (action === 'unsubscribe') {
          if (unsubscribeFrom(weSubscribers, email)) {
            weRemoved++;
            console.log(`  - WE subscriber: ${email.replace(/(.{2}).*(@.*)/, '$1***$2')} (unsubscribed)`);
          }
        } else {
          if (!weSubscribers.has(email)) {
            weSubscribers.add(email);
            weAdded++;
            console.log(`  + WE subscriber: ${email.replace(/(.{2}).*(@.*)/, '$1***$2')}`);
          }
        }
      }
    }

    console.log(`\nWE subscriber results: ${weAdded} subscribed, ${weRemoved} unsubscribed, ${weSubscribers.size} total`);

    cleanSubscriberSet(weSubscribers, 'WE subscriber');
    weList = Array.from(weSubscribers).filter(e => !isTestEmail(e)).sort();
    if (!DRY_RUN) {
      const weData = {
        _meta: {
          lastSynced: weWatermark,
          totalSubscribers: weList.length,
        },
        subscribers: weList,
      };
      fs.writeFileSync(SUBSCRIBERS_WESTEND_PATH, JSON.stringify(weData, null, 2));
      console.log(`Saved ${weList.length} WE subscribers to ${SUBSCRIBERS_WESTEND_PATH}`);
    } else {
      console.log(`(Dry run — would save ${weSubscribers.size} WE subscribers)`);
    }
  } else {
    console.log('\nSkipping West End subscriber sync (env vars not configured)');
  }

  // --- 4. Sync to Buttondown (after both lists are finalized) ---
  // Pass the other market's list as protectedEmails to prevent cross-market unsubscribes
  if (!DRY_RUN) {
    await syncButtondownContacts(subscribersList, [], 'Broadway', process.env.BUTTONDOWN_API_KEY, weSubscribers);
    if (weList.length > 0) {
      await syncButtondownContacts(weList, ['west-end'], 'West End', process.env.BUTTONDOWN_API_KEY, generalSubscribers);
    }
  }

  // --- 5. Sync to Resend audiences (after both lists are finalized) ---
  // Two separate audiences power broadcasts: Broadway (General) and West End.
  // Broadway broadcasts target the General audience; WE broadcasts target the WE
  // audience (see send-opening-night-broadcast.js → RESEND_WE_AUDIENCE_ID).
  // Audience ids are not secret (same convention as the hardcoded Broadway id).
  const resendApiKey = process.env.RESEND_API_KEY;
  const RESEND_BROADWAY_AUDIENCE_ID = process.env.RESEND_BROADWAY_AUDIENCE_ID || '472ec5ef-d7cc-4c48-8007-c0a6a302e7a4';
  const RESEND_WE_AUDIENCE_ID = process.env.RESEND_WE_AUDIENCE_ID || '0b17260b-6a72-4a5a-a700-7b7526f18d87';

  let resendUnsubscribed = new Set();
  if (!DRY_RUN && resendApiKey) {
    // West End subscribers belong in the WE audience only. Anyone subscribed to
    // BOTH markets stays in both audiences (only WE-only emails are pulled out
    // of the Broadway audience, where the old single-audience sync had merged them).
    const bwSet = new Set(subscribersList.map(e => e.toLowerCase()));
    const weOnly = new Set(weList.map(e => e.toLowerCase()).filter(e => !bwSet.has(e)));

    // Typo'd and fake contacts are judged inside syncResendAudience from Resend's
    // own records (planAudienceCleanup, BRO-9313), which keeps an unsubscribed
    // typo contact so its corrected address is never signed back up.
    const bw = await syncResendAudience(RESEND_BROADWAY_AUDIENCE_ID, 'Broadway', subscribersList, weOnly, resendApiKey);
    const we = await syncResendAudience(RESEND_WE_AUDIENCE_ID, 'West End', weList, null, resendApiKey);
    // Contacts are global in Resend, so an unsubscribe anywhere counts. A failed read = null (welcome then skips).
    resendUnsubscribed = bw && we ? new Set([...bw.unsubscribed, ...we.unsubscribed]) : null;
  } else if (!resendApiKey) {
    console.log('\n  Skipping Resend sync (no RESEND_API_KEY)');
  }

  // --- 6. City tags (BRO-6929): after the audiences exist, so contacts can be updated ---
  // --- 6. One-time welcome for list-only sign-ups (BRO-9313; off until LIST_WELCOME_SEND_FROM is set) ---
  if (resendUnsubscribed) {
    await sendListWelcomes({
      forms: [
        { market: 'broadway', formId: subscriberFormId, token: subscriberToken },
        { market: 'west-end', formId: weFormId, token: weToken },
      ],
      onListByMarket: {
        broadway: new Set(subscribersList.map(e => e.toLowerCase())),
        'west-end': new Set(weList.map(e => e.toLowerCase())),
      },
      unsubscribed: resendUnsubscribed,
      resendApiKey,
    });
  } else if (process.env.REQUIRE_MONEY_IMPORT === '1') {
    console.error('\nList welcome skipped: could not read Resend contacts');
    process.exitCode = 1;
  }

  await syncCityTags({ subscribersList, followFormId, followToken, subscriberFormId, subscriberToken, resendApiKey });
}

if (require.main === module) {
  main().catch(err => {
    console.error('Fatal error:', err.message);
    process.exit(1);
  });
}

module.exports = { syncResendAudience, cleanSubscriberSet, planAudienceCleanup, unsubscribeFrom, isTestEmail, fetchAllSubmissions, nextSyncWatermark, SYNC_WATERMARK_OVERLAP_MS };
