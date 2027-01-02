#!/usr/bin/env node
/**
 * send-welcome-series.js (BRO-9316)
 *
 * The getting-started series for new accounts: a welcome that depends on what
 * the account did in its first hour (paths A-F), a plain note from Tom on day
 * 2, and a day-10 email only when there is something real to say. Decisions
 * live in scripts/lib/welcome-series.js, copy in welcome-series-templates.js.
 *
 * ON/OFF: SERIES_SEND_FROM in scripts/lib/welcome-series.js. While it is null
 * a normal run exits before touching the network. 1 new account in 5 is a
 * control group for 12 weeks and keeps getting the old one-time welcome
 * (send-welcome-emails.js checks seriesEligible and leaves the rest to us).
 *
 * Once-only per step: a row in public.welcome_series_emails (primary key
 * user_id + step) is claimed before the Resend call, and each send carries an
 * Idempotency-Key. Transactional sends only, one recipient each (CLAUDE.md §17).
 *
 * Usage:
 *   node scripts/send-welcome-series.js                       # real run (switch on, CI only)
 *   node scripts/send-welcome-series.js --dry-run             # who would get what, right now
 *   node scripts/send-welcome-series.js --preview=DIR         # render every version from real
 *        accounts' activity (name and address replaced) into DIR, nothing sent
 *   node scripts/send-welcome-series.js --preview=DIR --send-tests=you@example.com
 *        # also send each version to that one address, subject marked [Test]
 *
 * Env: NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, RESEND_API_KEY,
 *      POSTHOG_PERSONAL_API_KEY + POSTHOG_PROJECT_ID (time zone, viewed shows)
 */

'use strict';

const fs = require('fs');
const path = require('path');
// Loaded first so a series module that fails to load still reaches the digest
// (that throw happens before main() and its .catch exist).
const { routeAlert, resolveCondition } = require('./lib/owner-alert-router');
const isManualRun = () => process.argv.some(a => a === '--dry-run' || a.startsWith('--preview') || a.startsWith('--send-tests') || a === '--help' || a === '-h');
if (require.main === module) {
  process.once('uncaughtException', (err) => {
    const redact = (t) => String(t).replace(/[^\s@]+@[^\s@]+/g, '[email]');
    console.error('Fatal while loading:', redact(err && err.stack));
    const report = isManualRun() ? Promise.resolve() : routeAlert({
      conditionKey: 'welcome-series:crash',
      disposition: 'digest',
      title: 'Getting-started email job crashed',
      description: `send-welcome-series.js could not start: ${redact(err && err.message).slice(0, 300)}`,
      severity: 'error',
    });
    report.catch(() => {}).finally(() => process.exit(1));
  });
}
const { hasHelpFlag } = require('./lib/cli-help.js');
const { enforceLocalSendGuard } = require('./lib/local-send-guard');
const { buildFromAddress, buildReplyToAddress, sleep } = require('./lib/email-templates');
const { applyUtm } = require('./lib/email-utm');
const db = require('./lib/supabase-service-rest');
const { anyRush } = require('./lib/special-lottery');
const { hasFinalClosingDate } = require('./lib/closing-line');
const series = require('./lib/welcome-series');
const tpl = require('./lib/welcome-series-templates');
const { getTierMarket } = require('./lib/market-label');
// Same From the reader feedback replies use (scripts/lib/feedback-reply-drafts.js).
const PERSONAL_FROM = 'Tom at Broadway Scorecard <updates@broadwayscorecard.com>';
const welcome = require('./lib/welcome-email');
// Email choices live in Resend (BRO-9315): the series is its own topic, so a
// reader can stop it alone, from the footer or their mail app's unsubscribe.
const { topicIdFor } = require('../src/lib/email-topics.js');
const prefsToken = require('../src/lib/email-prefs-token.js');
const TOPIC_KEY = 'getting_started';

const USAGE = `send-welcome-series.js — getting-started emails for new accounts (BRO-9316).

Usage:
  node scripts/send-welcome-series.js [--dry-run] [--preview=DIR [--send-tests=EMAIL]] [--allow-local-send]
  node scripts/send-welcome-series.js --help, -h
`;

const SITE = 'https://broadwayscorecard.com';
const LOOKBACK_DAYS = 14;
const PER_RUN_CAP = 20;
// Stop claiming new sends this long after the run starts. The workflow kills
// the step at 8 minutes; a claim (row written, then Resend called) cut off by
// that kill would read as sent. Each Resend call times out at 30s, so the last
// claim finishes well inside the limit.
const CLAIM_DEADLINE_MS = 5 * 60e3;
// The Scorecard math is the site's own (TypeScript); tsx lets plain node load it.
const tsxRequire = (p) => require('tsx/cjs/api').require(p, __filename);

function argValue(name) {
  const hit = process.argv.find(a => a.startsWith(`${name}=`));
  return hit ? hit.slice(name.length + 1) : null;
}
const label = (id) => `user ${String(id).slice(0, 8)}`;

// ── Catalog ───────────────────────────────────────────────────────────────

async function fetchJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(60000) });
  if (!res.ok) throw new Error(`GET ${url}: HTTP ${res.status}`);
  return res.json();
}

async function loadCatalog() {
  const [mobile, lottery, stats] = await Promise.all([
    fetchJson(`${SITE}/data/mobile-shows.json`),
    fetchJson(`${SITE}/data/lottery-rush.json`),
    fetchJson(`${SITE}/data/stats-shows.json`),
  ]);
  // venue-write-guard-ok: an in-memory catalog read from the public mobile feed for email copy; nothing is written to shows data
  // Same currency rule as the show page's lottery card (LotteryRushCard.tsx): £ in London.
  const { getCurrencySymbol } = tsxRequire('../src/lib/market-utils.ts');
  const byId = {};
  for (const s of mobile.shows || []) {
    const lr = (lottery.shows || {})[s.id] || {};
    byId[s.id] = {
      id: s.id, title: s.t, slug: s.s || s.id, venue: s.v || '', status: s.st,
      // The feed omits `cat` for Broadway. tierMarket picks the badge colours (West End Gold is 85).
      category: s.cat || 'broadway',
      tierMarket: getTierMarket({ category: s.cat || 'broadway', venue: s.v || '' }) || 'broadway',
      currency: getCurrencySymbol(s.cat || 'broadway', s.v || ''),
      // The kit's posterImg picks the image (poster first, 2:3 crop when there is one).
      images: { poster: (s.img && s.img.po) || null, thumbnail: (s.img && s.img.th) || null },
      // Only a score the show page itself shows (`pq`, scripts/lib/mobile-critic-score.js).
      criticScore: typeof s.cs === 'number' && s.cr && s.cr.pq === 1 ? s.cs : null,
      audienceGrade: (s.ag && s.ag.g) || null,
      opening: s.od || null, closing: s.cd || null,
      closingExtensionCount: s.closingExtensionCount ?? 0,
      lottery: lr.lottery && lr.lottery.price ? lr.lottery.price : null,
      rush: anyRush(lr)?.price || null,
    };
  }
  // Scorecard index exactly as My Shows builds it (bundle.ts + critics.ts).
  const bundle = tsxRequire('../src/lib/stats-ui/bundle.ts');
  const critics = tsxRequire('../src/lib/stats-ui/critics.ts');
  const criticIndex = {};
  for (const row of bundle.decodeStatsShows(stats)) {
    const m = byId[row.id];
    criticIndex[row.id] = {
      id: row.id, title: m ? m.title : row.title, slug: m ? m.slug : row.slug,
      compositeScore: row.compositeScore, criticReviewCount: row.criticReviewCount,
      category: row.category, status: row.status, audienceGrade: row.audienceGrade,
    };
  }
  return { byId, criticIndex, critics, openingDays: broadwayOpeningDays(byId) };
}

/**
 * Evenings an opening-night email goes to the General list: Broadway openings
 * only (send-opening-night-broadcast.js requires category === 'broadway').
 * Counting every market's openings made half of all evenings quiet and held
 * the next-evening welcomes by days (Dec 16 2026: off-Broadway and regional).
 */
function broadwayOpeningDays(byId) {
  // Intentionally NOT isBroadwayCategory: loadCatalog already maps a missing `cat`
  // to 'broadway', and this mirrors the broadcast's own exact category check.
  return new Set(Object.values(byId)
    .filter(s => s.opening && s.category === 'broadway')
    .map(s => s.opening.slice(0, 10)));
}

// ── Accounts and activity ─────────────────────────────────────────────────

/**
 * Accounts created since `sinceMs` with a confirmed address, oldest first.
 * welcome_series_accounts() (supabase/migrations/20261214_welcome_series_emails.sql)
 * reads auth.users in SQL, so no run scans every account.
 */
async function listAccounts(sinceMs) {
  try {
    return await db.rpc('welcome_series_accounts', { p_since: new Date(sinceMs).toISOString() });
  } catch (e) {
    // Before the migration is applied (previews only; a real run needs the table too).
    if (!/PGRST202|Could not find the function|404/.test(String(e.message))) throw e;
    console.warn('welcome_series_accounts() missing; paging the auth admin API instead');
    return listAccountsAdmin(sinceMs);
  }
}

async function listAccountsAdmin(sinceMs) {
  const base = process.env.NEXT_PUBLIC_SUPABASE_URL.replace(/\/$/, '');
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const out = [];
  for (let page = 1; ; page++) {
    const res = await fetch(`${base}/auth/v1/admin/users?page=${page}&per_page=200`, {
      headers: { apikey: key, Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(60000),
    });
    if (!res.ok) throw new Error(`admin/users: HTTP ${res.status}`);
    const users = (await res.json()).users || [];
    for (const u of users) {
      if (!u.email || !u.email_confirmed_at || u.deleted_at || new Date(u.created_at).getTime() < sinceMs) continue;
      const meta = u.user_metadata || {};
      out.push({ id: u.id, email: u.email, created_at: u.created_at, metaName: meta.full_name || meta.name || null });
    }
    if (users.length < 200) break;
  }
  const profiles = await selectIn('profiles', 'id,display_name', 'id', out.map(u => u.id));
  const names = Object.fromEntries(profiles.map(p => [p.id, p.display_name]));
  return out.map(u => ({ id: u.id, email: u.email, created_at: u.created_at, display_name: names[u.id] || u.metaName }));
}

/** PostgREST `in.(...)` lists stay short: one request per 80 ids. */
async function selectIn(table, select, column, ids) {
  const out = [];
  for (let i = 0; i < ids.length; i += 80) {
    out.push(...await db.selectRows(table, `select=${select}&${column}=in.(${ids.slice(i, i + 80).join(',')})&limit=10000`));
  }
  return out;
}

async function loadActivity(userIds) {
  const act = Object.fromEntries(userIds.map(id => [id, { reviews: [], watchlist: [], seenUnrated: [] }]));
  const [reviews, watch, seen] = await Promise.all([
    selectIn('reviews', 'user_id,show_id,rating,date_seen,created_at', 'user_id', userIds),
    selectIn('watchlist', 'user_id,show_id,created_at', 'user_id', userIds),
    selectIn('seen_unrated', 'user_id,show_id,created_at', 'user_id', userIds),
  ]);
  for (const r of reviews) act[r.user_id].reviews.push(r);
  for (const r of watch) act[r.user_id].watchlist.push(r);
  for (const r of seen) act[r.user_id].seenUnrated.push(r);
  return act;
}

/** Signed-in show-page views and time zone per account, from PostHog. */
async function loadPosthog(userIds, sinceIso, { required = false } = {}) {
  const out = Object.fromEntries(userIds.map(id => [id, { tz: null, views: [] }]));
  const key = process.env.POSTHOG_PERSONAL_API_KEY;
  const project = process.env.POSTHOG_PROJECT_ID;
  if (!userIds.length) return out;
  if (!key || !project) {
    // Without it every path-E account would look like F and every reader Eastern.
    if (required) throw new Error('POSTHOG_PERSONAL_API_KEY / POSTHOG_PROJECT_ID not set');
    console.warn('WARNING: no PostHog key, so no viewed shows or time zones (path E reads as F)');
    return out;
  }
  // diacritic-guard-ok: strips a UUID to hex and dashes, not a title
  const idList = userIds.map(id => `'${id.replace(/[^0-9a-f-]/gi, '')}'`).join(',');
  const query = `SELECT coalesce(properties.user_id, distinct_id) AS uid, properties.$pathname AS path,
      min(timestamp) AS first_at, any(properties.$geoip_time_zone) AS tz
    FROM events
    WHERE event = '$pageview' AND timestamp >= toDateTime('${sinceIso.slice(0, 19).replace('T', ' ')}')
      AND coalesce(properties.user_id, distinct_id) IN (${idList})
    GROUP BY uid, path LIMIT 50000`;
  const res = await fetch(`https://us.posthog.com/api/projects/${project}/query/`, {
    method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: { kind: 'HogQLQuery', query } }), signal: AbortSignal.timeout(90000),
  });
  if (!res.ok) throw new Error(`PostHog query: HTTP ${res.status}`);
  for (const [uid, p, firstAt, tz] of (await res.json()).results || []) {
    const o = out[uid];
    if (!o) continue;
    if (tz && !o.tz) o.tz = tz;
    const m = /^\/show\/([^/?#]+)/.exec(p || '');
    if (!m) continue;
    let slug;
    try { slug = decodeURIComponent(m[1]); } catch { continue; }
    o.views.push({ slug, at: firstAt });
  }
  return out;
}

// ── Per-account facts ─────────────────────────────────────────────────────

const isRated = (r) => r.rating !== null && r.rating !== undefined && r.rating !== '' && Number(r.rating) > 0;

function factsFor(user, act, ph, catalog, cutoffMs = Infinity) {
  const before = (r) => new Date(r.created_at || r.at).getTime() <= cutoffMs;
  const reviews = act.reviews.filter(before);
  const ratedIds = [...new Set(reviews.filter(isRated).map(r => r.show_id))];
  const seenIds = new Set(reviews.map(r => r.show_id));
  const unratedIds = [...new Set([
    ...reviews.filter(r => !isRated(r)).map(r => r.show_id),
    ...act.seenUnrated.filter(before).map(r => r.show_id),
  ])].filter(id => !ratedIds.includes(id));
  const wantIds = [...new Set(act.watchlist.filter(before).map(r => r.show_id))];
  const bySlug = {};
  for (const s of Object.values(catalog.byId)) bySlug[s.slug] = s;
  const touched = new Set([...seenIds, ...wantIds, ...unratedIds]);
  const viewedIds = [...new Set(ph.views.filter(before).map(v => bySlug[v.slug] && bySlug[v.slug].id).filter(Boolean))]
    .filter(id => !touched.has(id));
  return {
    ratedIds, unratedIds, wantIds, viewedIds,
    seenCount: reviews.length, // My Shows > Scorecard counts diary rows (MIN_ENTRIES_FOR_STATS)
    // Seen-without-stars shows not yet in the diary: rating one adds a row.
    seenAddable: unratedIds.filter(id => !seenIds.has(id)).length,
    path: series.classifyPath({ rated: ratedIds.length, seenNoStars: unratedIds.length, want: wantIds.length, viewed: viewedIds.length }),
    reviews,
  };
}

function scorecardFor(reviews, catalog) {
  const rows = reviews.map(r => ({ show_id: r.show_id, rating: r.rating, date_seen: r.date_seen }));
  const res = catalog.critics.youVsCritics(rows, catalog.criticIndex, { minDelta: 0, limit: 1 });
  const pick = [...res.youLovedIt, ...res.criticsRaved].sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))[0];
  const show = (id) => catalog.byId[id] || {};
  const split = pick && Math.abs(pick.delta) >= catalog.critics.CONTRARIAN_MIN_DELTA
    ? { ...show(pick.showId), title: pick.title, slug: pick.slug || show(pick.showId).slug, stars: pick.rating, criticScore: pick.criticScore }
    : null;
  return { critics: { comparable: res.comparable, aligned: res.aligned, alignment: res.alignment, label: res.label }, split };
}

/**
 * Rated shows as the Scorecard sees them (critics.ts youVsCritics): repeat
 * viewings averaged, and the critic score from the same index, so a row's
 * verdict always matches My Shows.
 */
function ratedRows(reviews, catalog) {
  const byShow = new Map();
  for (const r of reviews.filter(isRated)) {
    const list = byShow.get(r.show_id) || [];
    list.push(Number(r.rating));
    byShow.set(r.show_id, list);
  }
  const rows = [];
  for (const [id, ratings] of byShow) {
    const meta = catalog.criticIndex[id];
    if (!catalog.critics.hasDisplayableScore(meta)) continue;
    const stars = ratings.reduce((a, b) => a + b, 0) / ratings.length;
    rows.push({ ...(catalog.byId[id] || { title: meta.title, slug: meta.slug }), id, criticScore: meta.compositeScore, stars });
  }
  return rows;
}

const rowsFor = (ids, catalog) => ids.map(id => catalog.byId[id]).filter(Boolean);
/** To See / viewed lists: shows you can still buy, soonest closing first, then best reviewed. */
const playingRows = (ids, catalog) => {
  const rows = rowsFor(ids, catalog);
  const live = rows.filter(s => s.status !== 'closed');
  return (live.length ? live : rows).sort((a, b) =>
    (a.closing || '9999').localeCompare(b.closing || '9999') || (b.criticScore || 0) - (a.criticScore || 0));
};

/** "about 5 weeks from now", "12 days from now", "tomorrow": how long until a closing date. */
function timeLeft(days) {
  const d = Math.ceil(days);
  if (d <= 1) return d <= 0 ? 'today' : 'tomorrow';
  if (d < 14) return `${d} days from now`;
  return `about ${Math.round(d / 7)} weeks from now`;
}

function newsFor(ids, catalog, createdAt, now) {
  const items = [];
  for (const s of rowsFor(ids, catalog)) {
    if (hasFinalClosingDate({ closingDate: s.closing, closingExtensionCount: s.closingExtensionCount })) {
      const days = (new Date(s.closing).getTime() - now.getTime()) / 864e5;
      if (days >= 0 && days <= 45) {
        const dateText = new Date(s.closing + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'long', day: 'numeric', timeZone: 'UTC' });
        items.push({ show: s, kind: 'closing', dateText, leftText: timeLeft(days), news: `Closes ${dateText}` });
        continue;
      }
    }
    if (s.opening && new Date(s.opening) >= new Date(createdAt) && new Date(s.opening) <= now && typeof s.criticScore === 'number') {
      items.push({ show: s, kind: 'reviews', news: `Reviews are in: critics gave it ${Math.round(s.criticScore)}` });
    }
  }
  return items;
}

/**
 * Build the email for one step. Returns null when there is nothing to send
 * (a day-10 with no news). `who` overrides name and address for test copies.
 */
function buildFor(step, user, f, ctx) {
  const { catalog, now, stopUrl, showUpdatesOn, welcomeAt } = ctx;
  const base = { firstName: welcome.firstNameFrom(user.display_name), email: user.email, stopUrl };
  if (step === 'welcome') {
    const sc = scorecardFor(f.reviews, catalog);
    const rated = ratedRows(f.reviews, catalog);
    const data = {
      ...base, ratedCount: f.ratedIds.length, seenCount: f.seenCount, seenAddable: f.seenAddable, rated, ...sc, showUpdatesOn,
      want: playingRows(f.wantIds, catalog), seen: rowsFor(f.unratedIds, catalog), viewed: playingRows(f.viewedIds, catalog),
    };
    // A path whose list came out empty (no scored ratings, a save removed
    // since the first hour) gets the search welcome rather than an empty card.
    const list = { A: rated, B: rated, C: data.want, D: data.seen, E: data.viewed }[f.path];
    if (list && !list.length) return { kind: 'F', ...tpl.welcomeEducate({ ...data, rated: [], want: [], seen: [], viewed: [] }) };
    // Path A has two looks: the critic comparison opens at 5 rated with scores, like the site.
    const kind = f.path === 'A' && !(sc.critics.comparable >= 5) ? 'A-early' : f.path;
    // One welcome for every path (take six, Tom Dec 14); `kind` keeps the path for reporting.
    return { kind, ...tpl.welcomeEducate(data) };
  }
  if (step === 'note') {
    const kind = series.noteKind(f.path);
    // Personal: the day they signed up and the shows they actually touched.
    const titles = (ids) => ids.map(id => (catalog.byId[id] || {}).title).filter(Boolean);
    const signupDay = new Date(user.created_at).toLocaleDateString('en-US', { weekday: 'long', timeZone: series.validTz(ctx.tz) });
    const note = { ...base, signupDay, rated: titles(f.ratedIds), want: titles(f.wantIds), seen: titles(f.unratedIds), viewed: titles(f.viewedIds) };
    return { kind, ...(kind === 'question' ? tpl.noteQuestion(note) : tpl.noteFound(note)) };
  }
  if (step === 'day10') {
    const since = welcomeAt ? new Date(welcomeAt).getTime() : new Date(user.created_at).getTime();
    const added = f.reviews.filter(r => new Date(r.created_at).getTime() > since);
    // Shows rated since the welcome, compared using every viewing (as My Shows does).
    const addedIds = new Set(added.filter(isRated).map(r => r.show_id));
    const news = newsFor(f.viewedIds, catalog, user.created_at, now);
    const kind = series.day10Kind({ path: f.path, seenCount: f.seenCount, addedSinceWelcome: added.length, newsCount: news.length });
    if (kind === 'scorecard') {
      const titles = [...new Set(added.map(r => (catalog.byId[r.show_id] || {}).title).filter(Boolean))];
      return { kind, ...tpl.day10Scorecard({ ...base, ratedCount: f.ratedIds.length, wantCount: f.wantIds.length, added: titles, addedRated: ratedRows(f.reviews, catalog).filter(r => addedIds.has(r.id)), ...scorecardFor(f.reviews, catalog) }) };
    }
    if (kind === 'news') return { kind, ...tpl.day10News({ ...base, items: news }) };
    return null;
  }
  throw new Error(`unknown step ${step}`);
}

function tagged(email, step, kind) {
  return { ...email, html: applyUtm(email.html, { source: 'welcome-series', campaign: `welcome-${step}-${kind}` }) };
}

// Resend allows about 2 requests a second for the whole team, and other jobs
// share it. Every call here goes through resendFetch: at least
// RESEND_GAP_MS since the last one, and a 429 waits (Retry-After) and retries.
const RESEND_GAP_MS = 600;
let lastResendAt = 0;
async function resendFetch(p, init) {
  for (let attempt = 0; ; attempt++) {
    const wait = lastResendAt + RESEND_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastResendAt = Date.now();
    const res = await fetch(`https://api.resend.com${p}`, { ...init, signal: AbortSignal.timeout(30000) });
    if (res.status !== 429 || attempt >= 2) return res;
    const after = Number(res.headers.get('retry-after'));
    await sleep(Number.isFinite(after) && after > 0 ? Math.min(after, 10) * 1000 : 2000);
  }
}

/**
 * One Resend API call. `notFoundOk` makes a 404 answer null (only for reads
 * where "no such record" is a real answer); any other failure throws, so a
 * reader's choices that could not be read never count as "keep sending".
 */
async function resendApi(method, p, body, { notFoundOk = false, okStatuses = [] } = {}) {
  const res = await resendFetch(p, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.RESEND_API_KEY}` },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (res.status === 404 && notFoundOk) return null;
  if (okStatuses.includes(res.status)) return {};
  if (!res.ok) throw new Error(`Resend ${method} ${p.split('/').slice(0, 2).join('/')} ${res.status}`);
  return res.json();
}

/**
 * Just before a step goes out: has this reader stopped the getting-started
 * emails, or paused all email? A new account that is not a Resend contact yet
 * is added as one (no list, so it gets no broadcasts), because the settings
 * page and one-click unsubscribe only work for contacts. Returns the stop
 * reason or null.
 */
async function checkStopped(email, { dryRun }) {
  const e = prefsToken.normalizeEmail(email);
  const contact = await resendApi('GET', `/contacts/${encodeURIComponent(e)}`, null, { notFoundOk: true });
  if (!contact) {
    if (dryRun) return null;
    // 409: another run (or the sign-up flow) added it a moment ago; it is new, so nothing is switched off.
    await resendApi('POST', '/contacts', { email: e, unsubscribed: false }, { okStatuses: [409] });
    return null;
  }
  if (!contact.id) throw new Error('Resend contact read had no id');
  if (contact.unsubscribed) return series.stopReason({ contact, topics: [], topicId: topicIdFor(TOPIC_KEY) });
  const topics = await resendApi('GET', `/contacts/${contact.id}/topics`);
  if (!topics || !Array.isArray(topics.data)) throw new Error('Resend topics read had no list');
  return series.stopReason({ contact, topics: topics.data, topicId: topicIdFor(TOPIC_KEY) });
}

/** Signed links for one reader: the footer's settings page and the one-click unsubscribe. */
function linksFor(email) {
  const key = prefsToken.signingKey();
  if (!key) throw new Error('no email-prefs signing key (EMAIL_PREFS_SECRET or SUPABASE_SERVICE_ROLE_KEY)');
  return { stopUrl: prefsToken.settingsUrl(email, key), oneClickUrl: prefsToken.oneClickUrl(email, TOPIC_KEY, key) };
}

async function resendSend({ to, email, idempotencyKey, step, kind, oneClickUrl }) {
  let res;
  try {
    res = await resendFetch('/emails', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json', Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
      ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
    },
    body: JSON.stringify({
      // A note that asks the reader something comes from Tom by name (personal emails, Dec 14).
      from: email.personal ? PERSONAL_FROM : buildFromAddress('broadway'), reply_to: buildReplyToAddress(), to: [to],
      subject: email.subject, html: email.html, text: email.text,
      // Resend skips a contact opted out of this topic; checkStopped already did.
      topic_id: topicIdFor(TOPIC_KEY),
      ...(oneClickUrl ? { headers: { 'List-Unsubscribe': `<${oneClickUrl}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } } : {}),
      // diacritic-guard-ok: Resend tag value built from fixed ASCII step names
      tags: [{ name: 'category', value: 'welcome-series' }, { name: 'step', value: `${step}-${kind}`.replace(/[^a-zA-Z0-9_-]/g, '') }],
    }),
  });
  } catch (e) {
    return { statusCode: 0, body: String(e && e.message) };
  }
  const body = await res.text().catch(() => '');
  return { statusCode: res.status, body };
}

// ── Preview / test copies ─────────────────────────────────────────────────

/**
 * For each version, the newest real account (last 60 days) whose activity
 * produces it. Names and addresses are swapped for the tester's; the shows,
 * ratings and numbers are that account's own.
 */
async function preview(dir, sendTo) {
  const now = new Date();
  const catalog = await loadCatalog();
  const since = now.getTime() - 60 * 864e5;
  const users = (await listAccounts(since)).sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  const act = await loadActivity(users.map(u => u.id));
  const ph = await loadPosthog(users.map(u => u.id), new Date(since).toISOString());
  const showUpdatesOn = false;
  const want = ['welcome:A', 'welcome:A-early', 'welcome:B', 'welcome:C', 'welcome:D', 'welcome:E', 'welcome:F', 'note:question', 'note:found', 'day10:scorecard', 'day10:news'];
  const found = {};
  for (const u of users) {
    const firstHour = new Date(u.created_at).getTime() + series.CLASSIFY_AFTER_MINUTES * 60e3;
    const f1 = factsFor(u, act[u.id], ph[u.id], catalog, firstHour);
    const fNow = factsFor(u, act[u.id], ph[u.id], catalog);
    // E/F go out at the first hour; A-D the next evening (use what they have now).
    const f = (f1.path === 'E' || f1.path === 'F') ? f1 : { ...fNow, path: fNow.path === 'E' || fNow.path === 'F' ? f1.path : fNow.path };
    const tester = { ...u, display_name: 'Tom', email: sendTo || 'you@example.com' };
    const ctx = { catalog, now, tz: ph[u.id].tz, stopUrl: linksFor(tester.email).stopUrl, showUpdatesOn, welcomeAt: series.baseDueAt('welcome', f1.path, u.created_at, ph[u.id].tz) };
    for (const step of ['welcome', 'note', 'day10']) {
      const e = buildFor(step, tester, f, ctx);
      if (!e) continue;
      const k = `${step}:${e.kind}`;
      if (!found[k] && want.includes(k)) found[k] = { e, user: u, path: f.path };
    }
    if (want.every(k => found[k])) break;
  }
  fs.mkdirSync(dir, { recursive: true });
  const summary = [];
  for (const version of want) {
    const hit = found[version];
    if (!hit) { summary.push(`${version}: no real account produces this version right now`); continue; }
    const fileStem = version.replace(':', '-');
    fs.writeFileSync(path.join(dir, `${fileStem}.html`), hit.e.html);
    fs.writeFileSync(path.join(dir, `${fileStem}.txt`), `Subject: ${hit.e.subject}\nPreheader: ${hit.e.preheader}\n\n${hit.e.text}`);
    summary.push(`${version}: "${hit.e.subject}" from ${label(hit.user.id)} (path ${hit.path}, signed up ${hit.user.created_at.slice(0, 10)})`);
    if (sendTo) {
      const [step, kind] = version.split(':');
      const email = tagged({ ...hit.e, subject: `[Test, ${describe(step, kind)}] ${hit.e.subject}` }, step, kind);
      const r = await resendSend({ to: sendTo, email, step, kind });
      summary[summary.length - 1] += r.statusCode === 200 ? '  [sent]' : `  [send failed ${r.statusCode}]`;
      await sleep(600);
    }
  }
  fs.writeFileSync(path.join(dir, 'summary.txt'), summary.join('\n') + '\n');
  console.log(summary.join('\n'));
}

function describe(step, kind) {
  if (step === 'welcome') return kind === 'A-early' ? 'welcome, path A under 5 rated' : `welcome, path ${kind}`;
  if (step === 'note') return kind === 'question' ? 'day 2 note, paths A-D' : 'day 2 note, paths E-F';
  return kind === 'scorecard' ? 'day 10 Scorecard' : 'day 10 news';
}

// ── Scheduled run ─────────────────────────────────────────────────────────

/** Static images the templates link to (public/), checked on the live site before a send. */
const EMAIL_ASSETS = [
  '/email/icons/to-see-bookmark.png', '/email/icons/rate-star.png',
  '/email/stars/full.png', '/email/stars/half.png', '/email/stars/empty.png',
  '/email/welcome/diary.jpg', '/email/welcome/scorecard.jpg', '/email/welcome/vs-critics.jpg', '/email/welcome/to-see.jpg',
];
async function missingEmailAssets(fetchImpl = fetch) {
  const missing = [];
  for (const p of EMAIL_ASSETS) {
    const ok = await fetchImpl(`${SITE}${p}`, { method: 'HEAD', signal: AbortSignal.timeout(15000) })
      .then(r => r.ok && /^image\//.test(r.headers.get('content-type') || ''), () => false);
    if (!ok) missing.push(p);
  }
  return missing;
}

async function run({ dryRun }) {
  const startedAt = Date.now();
  const sendFrom = series.SERIES_SEND_FROM;
  if (!sendFrom && !dryRun) { console.log('Welcome series is OFF (SERIES_SEND_FROM is null). Nothing to do.'); return; }
  const now = new Date();
  const since = Math.max(now.getTime() - LOOKBACK_DAYS * 864e5, sendFrom ? new Date(sendFrom).getTime() : 0);
  // Every picture the emails point at must be live first: a broken image in
  // a reader's inbox can't be fixed after the send (BRO-9316 review).
  const missingAssets = await missingEmailAssets();
  if (missingAssets.length) {
    const msg = `Email images not live yet, sending nothing: ${missingAssets.join(', ')}`;
    console.log(msg);
    if (dryRun) console.log('DRY RUN: a live run would hold every send until these are live.');
    else {
      await routeAlert({ conditionKey: 'welcome-series:assets-missing', disposition: 'digest', title: 'Getting-started emails held: images not on the site', description: msg, severity: 'warning' }).catch(() => {});
      return;
    }
  }
  if (!missingAssets.length && !dryRun) resolveCondition('welcome-series:assets-missing', { reason: 'every email image is live' });
  const catalog = await loadCatalog();
  // A dry run before switch-on previews every recent account; once on, it shows
  // what a live run would do (the control group never appears as "would send").
  const users = (await listAccounts(since)).filter(u => (dryRun && !sendFrom) || series.seriesEligible({ userId: u.id, createdAt: u.created_at }).eligible);
  if (!users.length) {
    console.log('No accounts in the series window.');
    if (!dryRun) await reportRun({ failures: 0, missed: 0 });
    return;
  }
  const ids = users.map(u => u.id);
  const [act, ph, history] = await Promise.all([
    loadActivity(ids), loadPosthog(ids, new Date(since).toISOString(), { required: !dryRun }),
    selectIn('welcome_series_emails', 'user_id,step,status,sent_at,path', 'user_id', ids)
      // A dry run works before the table exists (it only reads).
      .catch((e) => { if (dryRun) { console.log(`(no send history: ${e.message.slice(0, 80)})`); return []; } throw e; }),
  ]);
  const hist = {};
  for (const h of history) (hist[h.user_id] = hist[h.user_id] || {})[h.step] = { at: h.sent_at, status: h.status, path: h.path };
  let sent = 0;
  let failures = 0;
  let missed = 0;
  for (const u of users) {
    if (sent >= PER_RUN_CAP) break;
    if (!dryRun && Date.now() - startedAt > CLAIM_DEADLINE_MS) { console.log('Claim deadline reached; the next run continues.'); break; }
    const h = hist[u.id] || {};
    const tz = ph[u.id].tz;
    const firstHour = new Date(u.created_at).getTime() + series.CLASSIFY_AFTER_MINUTES * 60e3;
    const f1 = factsFor(u, act[u.id], ph[u.id], catalog, firstHour);
    const decision = series.nextAction({ now, createdAt: u.created_at, path: (h.welcome && h.welcome.path) || f1.path, tz, history: h, openingDays: catalog.openingDays });
    if (decision.action === 'wait' || decision.action === 'done') continue;
    if (decision.action === 'miss') {
      console.log(`  ${label(u.id)}: ${decision.step} missed its window`);
      missed++;
      if (!dryRun) await db.insertIgnoreDuplicates('welcome_series_emails', { user_id: u.id, step: decision.step, status: 'missed', path: f1.path });
      continue;
    }
    const fNow = factsFor(u, act[u.id], ph[u.id], catalog);
    const f = decision.step === 'welcome' && (f1.path === 'E' || f1.path === 'F') ? f1
      : { ...fNow, path: (h.welcome && h.welcome.path) || (['E', 'F'].includes(fNow.path) ? f1.path : fNow.path) };
    const links = linksFor(u.email);
    const email = buildFor(decision.step, u, f, { catalog, now, tz, stopUrl: links.stopUrl, showUpdatesOn: false, welcomeAt: h.welcome && h.welcome.status === 'sent' ? h.welcome.at : null });
    if (!email) {
      console.log(`  ${label(u.id)}: ${decision.step} has nothing worth sending`);
      if (!dryRun) await db.insertIgnoreDuplicates('welcome_series_emails', { user_id: u.id, step: decision.step, status: 'skipped', path: f.path });
      continue;
    }
    let stopped;
    try { stopped = await checkStopped(u.email, { dryRun }); } catch (e) {
      console.error(`  ${label(u.id)}: could not read email choices (${e.message}); next run retries`);
      failures++;
      continue;
    }
    if (stopped) {
      // Only this step is dropped. Choices can change (a 30-day pause, or
      // switching Getting started back on), so each later step asks again.
      console.log(`  ${label(u.id)}: ${decision.step} not sent, emails stopped (${stopped})`);
      if (!dryRun) await db.insertIgnoreDuplicates('welcome_series_emails', { user_id: u.id, step: decision.step, status: 'stopped', path: f.path });
      continue;
    }
    console.log(`  ${label(u.id)}: ${dryRun ? 'would send' : 'sending'} ${decision.step} (${email.kind})`);
    if (dryRun) continue;
    // Checked again here: the reads above can retry for minutes, and a claim
    // must leave time to send before the workflow's timeout kills the run
    // (a killed run would leave the step marked sent with nothing sent).
    if (Date.now() - startedAt > CLAIM_DEADLINE_MS) { console.log('Claim deadline reached; the next run continues.'); break; }
    const claimed = await db.insertIgnoreDuplicates('welcome_series_emails', { user_id: u.id, step: decision.step, status: 'sent', path: f.path, kind: email.kind });
    if (claimed.length !== 1) continue;
    const r = await resendSend({ to: u.email, email: tagged(email, decision.step, email.kind), idempotencyKey: series.idempotencyKeyFor(u.id, decision.step), step: decision.step, kind: email.kind, oneClickUrl: links.oneClickUrl });
    // 409 on an Idempotency-Key means Resend already took this step for this
    // account (an earlier attempt whose answer was lost): keep the claim.
    if (r.statusCode !== 200 && r.statusCode !== 409) {
      console.error(`  ${label(u.id)}: Resend ${r.statusCode}; claim released, next run retries`);
      try {
        await db.deleteRows('welcome_series_emails', `user_id=eq.${u.id}&step=eq.${decision.step}`);
      } catch (e) {
        // The claim is stuck as 'sent' and this reader would silently miss
        // the step: say so loudly instead of crashing the rest of the run.
        console.error(`  ${label(u.id)}: could not release the claim (${e.message}); ${decision.step} will not retry by itself`);
        await routeAlert({ conditionKey: 'welcome-series:stuck-claim', disposition: 'digest', title: 'A getting-started email is marked sent but was not', description: `Resend refused ${decision.step} for account ${u.id.slice(0, 8)} and the claim row could not be removed (${e.message}). Delete that welcome_series_emails row so the next run retries.`, severity: 'error' }).catch(() => {});
      }
      failures++;
      continue;
    }
    sent++;
  }
  console.log(`Done: ${sent} sent${failures ? `, ${failures} failed (retried next run)` : ''}${missed ? `, ${missed} missed` : ''}.`);
  if (!dryRun) await reportRun({ failures, missed });
  if (failures) process.exitCode = 1;
}

// Trouble goes to the Daily Digest through the alert router, once per
// incident (the workflow commits the router's ledger). The workflow runs this
// step with continue-on-error, so these lines are how a series problem is
// seen: it never turns the old welcome email's run red.
async function reportRun({ failures, missed }) {
  if (failures) {
    await routeAlert({
      conditionKey: 'welcome-series:failed',
      disposition: 'digest',
      title: 'Getting-started email send failed',
      description: `${failures} getting-started email(s) failed with a retryable error. The claims were released, so the next run retries.`,
      severity: 'error',
    });
  } else {
    resolveCondition('welcome-series:failed', { reason: 'a run completed with no send failures' });
  }
  // A missed step is never sent later. Runs come about hourly (cron plus
  // cron-redispatch), so a miss means runs stopped for 12h or more.
  if (missed) {
    await routeAlert({
      conditionKey: 'welcome-series:missed',
      disposition: 'digest',
      title: 'Getting-started emails missed their send window',
      description: `${missed} getting-started email(s) were not sent within ${series.SEND_WINDOW_HOURS}h of when they were due and were dropped. Check that Send Welcome Emails is running about hourly.`,
      severity: 'warning',
    });
  } else {
    resolveCondition('welcome-series:missed', { reason: 'a run completed with no missed steps' });
  }
  resolveCondition('welcome-series:crash', { reason: 'a run completed without crashing' });
}

function testAddressAllowed(addr) {
  const a = String(addr).trim().toLowerCase();
  const owner = String(process.env.OWNER_EMAIL || '').trim().toLowerCase();
  return /@resend\.dev$/.test(a) || (!!owner && a === owner);
}

async function main() {
  if (hasHelpFlag(process.argv.slice(2))) { console.log(USAGE); return; }
  const previewDir = argValue('--preview');
  const sendTests = argValue('--send-tests');
  if (sendTests && !testAddressAllowed(sendTests)) {
    console.error('--send-tests goes only to OWNER_EMAIL or a @resend.dev test address.');
    process.exit(2);
  }
  if (previewDir) return preview(path.resolve(previewDir), sendTests);
  const dryRun = process.argv.includes('--dry-run');
  enforceLocalSendGuard('send-welcome-emails.yml', { previewFlags: ['--dry-run', '--preview='] });
  return run({ dryRun });
}

if (require.main === module) {
  main().catch(async (err) => {
    console.error('Fatal:', welcome.redactEmails(err.stack || err.message));
    if (!isManualRun()) await routeAlert({
      conditionKey: 'welcome-series:crash',
      disposition: 'digest',
      title: 'Getting-started email job crashed',
      description: `send-welcome-series.js stopped before finishing: ${welcome.redactEmails(err.message).slice(0, 300)}`,
      severity: 'error',
    }).catch(() => {});
    process.exit(1);
  });
}

module.exports = { broadwayOpeningDays, factsFor, buildFor, newsFor, scorecardFor, checkStopped, RESEND_GAP_MS, missingEmailAssets, EMAIL_ASSETS };
