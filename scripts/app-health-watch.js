#!/usr/bin/env node
'use strict';
/**
 * app-health-watch.js (BRO-9582): every 30 min, email Tom about iOS app
 * crashes, app errors, analytics going quiet, and new App Store reviews.
 * Decisions live in scripts/lib/app-health-watch.js.
 *
 * State (what was already reported) is a small JSON file the workflow keeps in
 * the Actions cache: --state=<path>. A missing file means first run.
 *
 * Usage:
 *   node scripts/app-health-watch.js --state=app-watch-state.json        # live: emails Tom
 *   node scripts/app-health-watch.js --dry-run [--state=...]             # prints counts, sends nothing
 *   node scripts/app-health-watch.js --dry-run --print-email             # local only: prints the email HTML
 *
 * Env: POSTHOG_PERSONAL_API_KEY, SENTRY_AUTH_TOKEN (+ SENTRY_ORG), RESEND_API_KEY, OWNER_EMAIL.
 * A source whose key is missing is skipped with a warning; the others still run.
 * PUBLIC repo, public logs: this prints counts only, never review text or person ids.
 */
require('./lib/cli-help').exitOnHelp(module);
const fs = require('fs');
const L = require('./lib/app-health-watch');

const args = process.argv.slice(2);
const flag = (n) => args.includes(`--${n}`);
const opt = (n, d) => { const a = args.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : d; };
const DRY = flag('dry-run');
const STATE_PATH = opt('state', '');
const APP_ID = '6760090370';
const STOREFRONTS = ['us', 'gb', 'ca', 'au', 'ie', 'nz'];
const QUIET_HOURS = 24;
const log = (...a) => console.log('[app-watch]', ...a);

function loadState() {
  if (!STATE_PATH || !fs.existsSync(STATE_PATH)) return null;
  try { return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')); } catch { return null; }
}

// Every cold start of the last 46h (late-arriving events included), each judged
// against the event before it; the 2-day inner window gives that previous event.
// Already-reported ones are skipped by event id, so no watermark is needed.
async function posthogCrashes() {
  const { phQuery } = require('./lib/posthog-query');
  const rows = await phQuery(`
    SELECT id, person, ts, build, version, prevEvent, prevTs FROM (
      SELECT toString(uuid) AS id, toString(person_id) AS person, timestamp AS ts, event,
        toString(properties.$app_build) AS build, toString(properties.$app_version) AS version,
        lagInFrame(event) OVER (PARTITION BY person_id ORDER BY timestamp ROWS BETWEEN 1 PRECEDING AND CURRENT ROW) AS prevEvent,
        lagInFrame(timestamp) OVER (PARTITION BY person_id ORDER BY timestamp ROWS BETWEEN 1 PRECEDING AND CURRENT ROW) AS prevTs
      FROM events
      WHERE timestamp > now() - INTERVAL 2 DAY
        AND properties.$lib = 'posthog-react-native'
        AND properties.$app_build IS NOT NULL AND toString(properties.$app_build) NOT IN ('', '1')
        -- the launch-timing event can land just before Application Opened in the
        -- same launch; it says nothing about how the previous session ended
        AND event != 'app_launch_timing'
    ) WHERE event = 'Application Opened' AND ts > now() - INTERVAL 46 HOUR
    ORDER BY ts`);
  return (rows || []).map(([id, person, ts, build, version, prevEvent, prevTs]) => ({
    id, person, ts: toIso(ts), build, version, prevEvent: prevEvent || '', prevTs: toIso(prevTs),
  }));
}

function toIso(v) {
  if (!v) return '';
  const s = String(v);
  const d = /Z$|[+-]\d\d:?\d\d$/.test(s) ? new Date(s) : new Date(s.replace(' ', 'T') + 'Z');
  return Number.isFinite(d.getTime()) ? d.toISOString() : '';
}

async function posthogVolume() {
  const { phQuery } = require('./lib/posthog-query');
  // Phone installs only: no build = a non-phone runtime, build 1 = simulator (see isPhoneBuild).
  const where = `properties.$lib = 'posthog-react-native' AND properties.$app_build IS NOT NULL AND toString(properties.$app_build) NOT IN ('', '1')`;
  const [[recent]] = await phQuery(`SELECT count() FROM events WHERE ${where} AND timestamp > now() - INTERVAL ${QUIET_HOURS} HOUR`);
  // The 7 full UTC days before the quiet window, bucketed in UTC.
  const daily = await phQuery(`SELECT toString(toDate(toTimeZone(timestamp, 'UTC'))) AS d, count() FROM events WHERE ${where}
    AND timestamp >= toStartOfDay(toTimeZone(now() - INTERVAL ${QUIET_HOURS} HOUR, 'UTC')) - INTERVAL 7 DAY
    AND timestamp < toStartOfDay(toTimeZone(now() - INTERVAL ${QUIET_HOURS} HOUR, 'UTC')) GROUP BY d ORDER BY d`);
  const byDay = new Map((daily || []).map(([d, n]) => [String(d).slice(0, 10), Number(n)]));
  const base = new Date(Date.now() - QUIET_HOURS * 3600e3);
  base.setUTCHours(0, 0, 0, 0);
  const counts = [];
  for (let i = 7; i >= 1; i--) counts.push(byDay.get(new Date(base.getTime() - i * 86400e3).toISOString().slice(0, 10)) || 0);
  return { recentCount: Number(recent) || 0, dailyCounts: counts };
}

async function sentryAppIssues() {
  const org = process.env.SENTRY_ORG || 'broadway-scorecard';
  // Only the app sends "dist" (its build number); the website never does.
  const q = encodeURIComponent('is:unresolved has:dist');
  const res = await fetch(`https://sentry.io/api/0/projects/${org}/broadway-scorecard/issues/?query=${q}&statsPeriod=14d&sort=date&limit=100`, {
    headers: { Authorization: `Bearer ${process.env.SENTRY_AUTH_TOKEN}` }, signal: AbortSignal.timeout(60000),
  });
  if (!res.ok) throw new Error(`Sentry ${res.status}`);
  const list = await res.json();
  if (!Array.isArray(list)) throw new Error('Sentry: unexpected answer');
  return {
    issues: list.map((i) => ({ id: String(i.id), title: i.title, permalink: i.permalink, count: Number(i.count) || 0, userCount: i.userCount || 0, firstSeen: i.firstSeen })),
    url: `https://${org}.sentry.io/issues/?query=${q}`,
  };
}

/** Reviews from every storefront, and how many feeds actually answered. */
async function appStoreReviews() {
  const all = []; const feedsRead = [];
  for (const cc of STOREFRONTS) {
    try {
      const res = await fetch(`https://itunes.apple.com/${cc}/rss/customerreviews/page=1/id=${APP_ID}/sortby=mostrecent/json`, { signal: AbortSignal.timeout(20000) });
      if (!res.ok) { log(`review feed ${cc}: HTTP ${res.status}`); continue; }
      const json = await res.json();
      if (!L.isFeedShape(json)) { log(`review feed ${cc}: unexpected answer`); continue; }
      feedsRead.push(cc);
      all.push(...L.parseRssReviews(json, cc));
    } catch (e) { log(`review feed ${cc}: ${e.message}`); }
  }
  return { reviews: all, feedsOk: feedsRead.length, feedsRead };
}

/** Per-storefront rating counts: { cc: { count, average } }. Failed storefronts are left out. */
async function storeRatings() {
  const out = {};
  for (const cc of STOREFRONTS) {
    try {
      const res = await fetch(`https://itunes.apple.com/lookup?id=${APP_ID}&country=${cc}`, { signal: AbortSignal.timeout(20000) });
      if (!res.ok) continue;
      const r = (await res.json()).results?.[0];
      if (!r) continue;
      out[cc] = { count: Number(r.userRatingCount) || 0, average: Number(r.averageUserRating) || 0 };
    } catch { /* one storefront failing is fine */ }
  }
  return out;
}

async function main() {
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const prev = loadState();
  const state = { ...(prev || {}), lastRunAt: nowIso };
  const found = { crashes: [], quiet: null, sentryFresh: [], sentrySpikes: [], sentryUrl: '', reviews: [], rating: null, blind: [] };
  const failed = { posthog: false, sentry: false, apple: false };
  const after = []; // state changes that only stick once the email went out

  if (process.env.POSTHOG_PERSONAL_API_KEY) {
    try {
      const crashes = L.findCrashRestarts(await posthogCrashes());
      const seen = prev?.crashSeen || null;
      if (!seen) {
        // No memory yet: only the last 2h is news; remember the rest silently.
        const old = crashes.filter((c) => now - Date.parse(c.ts) >= 2 * 3600e3).map((c) => c.id);
        state.crashSeen = old;
        found.crashes = L.crashesToSend(crashes, old, null, now);
      } else found.crashes = L.crashesToSend(crashes, seen, prev?.lastCrashEmailAt, now);
      delete state.crashWatermark;
      if (found.crashes.length) {
        const base = state.crashSeen || [];
        after.push(() => {
          state.crashSeen = [...base, ...found.crashes.map((c) => c.id)].slice(-2000);
          state.lastCrashEmailAt = nowIso;
        });
      }
      const vol = await posthogVolume();
      found.quiet = L.quietAlert({ ...vol, quietHours: QUIET_HOURS, lastAlertIso: prev?.quietAlertAt, nowMs: now });
      if (found.quiet) after.push(() => { state.quietAlertAt = nowIso; });
      log(`posthog: ${crashes.length} crash-like restarts in window, ${found.crashes.length} to report; ${vol.recentCount} events in ${QUIET_HOURS}h; daily ${vol.dailyCounts.join(',')}`);
    } catch (e) { failed.posthog = true; log(`posthog failed: ${e.message}`); }
  } else { failed.posthog = true; log('POSTHOG_PERSONAL_API_KEY not set; crash and quiet checks skipped'); }

  if (process.env.SENTRY_AUTH_TOKEN) {
    try {
      const { issues, url } = await sentryAppIssues();
      const ch = L.sentryChanges(issues, prev?.sentry || null, { nowMs: now });
      found.sentryFresh = ch.fresh; found.sentrySpikes = ch.spikes; found.sentryUrl = url;
      after.push(() => { state.sentry = ch.state; });
      if (!ch.fresh.length && !ch.spikes.length) state.sentry = ch.state;
      log(`sentry: ${issues.length} open app issues; ${ch.fresh.length} new, ${ch.spikes.length} growing`);
    } catch (e) { failed.sentry = true; log(`sentry failed: ${e.message}`); }
  } else { failed.sentry = true; log('SENTRY_AUTH_TOKEN not set; Sentry check skipped'); }

  const { reviews, feedsOk, feedsRead } = await appStoreReviews();
  const ratings = await storeRatings();
  // Blind = most review feeds unreadable (one flaky storefront is normal).
  failed.apple = feedsOk < Math.ceil(STOREFRONTS.length / 2);
  if (feedsOk) {
    const prevFeeds = prev?.reviewFeedsRead || [];
    found.reviews = L.newReviews(reviews, prev?.reviewSeen, { newFeeds: feedsRead.filter((cc) => !prevFeeds.includes(cc)), nowMs: now });
    const nextSeen = L.nextReviewSeen(prev?.reviewSeen, reviews.map((r) => r.id));
    const nextFeeds = [...new Set([...prevFeeds, ...feedsRead])];
    const apply = () => { state.reviewSeen = nextSeen; state.reviewFeedsRead = nextFeeds; };
    if (found.reviews.length) after.push(apply); else apply();
  }
  if (Object.keys(ratings).length) {
    found.rating = L.ratingChange(prev?.ratings, ratings);
    const merged = { ...(prev?.ratings || {}), ...ratings };
    if (found.rating) after.push(() => { state.ratings = merged; }); else state.ratings = merged;
  }
  const ratingTotal = Object.values(ratings).reduce((n, r) => n + r.count, 0);
  log(`app store: ${feedsOk}/${STOREFRONTS.length} feeds read, ${reviews.length} reviews in feeds, ${found.reviews.length} new; ${ratingTotal} ratings across ${Object.keys(ratings).length} storefronts`);

  state.failStreaks = L.failureStreaks(prev?.failStreaks, failed);
  const blind = L.blindSources(state.failStreaks, prev?.blindToldAt, now);
  found.blind = blind.names;
  if (blind.keys.length) after.push(() => { state.blindToldAt = { ...(prev?.blindToldAt || {}), ...Object.fromEntries(blind.keys.map((k) => [k, nowIso])) }; });

  const email = L.buildAlertEmail(found);
  if (!email) log('nothing to report');
  else if (DRY) {
    log(`DRY RUN: would email (${email.ids.length} findings)`);
    if (flag('print-email')) { console.log(email.subject); console.log(email.html); }
  } else {
    try {
      const { sendOwnerEmail } = require('./lib/owner-email-send');
      const to = process.env.OWNER_EMAIL;
      if (!to) throw new Error('OWNER_EMAIL not set');
      // Same findings on the same day = same send key, so a rerun never emails twice.
      const hash = require('crypto').createHash('sha1').update(email.ids.join('|')).digest('hex').slice(0, 12);
      const { id } = await sendOwnerEmail({ fromName: 'BWSC App Watch', subject: email.subject, html: email.html, to, keyPrefix: 'app-watch', weekKey: nowIso.slice(0, 10), payloadHash: hash });
      log(`emailed Tom (${id})`);
      for (const fn of after) fn();
    } catch (e) {
      // Keep what was learned (failure streaks, quiet sources); the findings stay
      // unreported and go out on the next run. Red run reaches the digest.
      if (STATE_PATH) fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
      throw new Error(`email not sent: ${e.message}`);
    }
  }

  if (STATE_PATH && !DRY) fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
  const red = Object.entries(state.failStreaks).filter(([, n]) => n >= L.FAIL_RED_AFTER);
  if (red.length) {
    // State is saved; a red run reaches the failure notifier (digest, not Tom's inbox).
    console.error(`[app-watch] sources failing ${L.FAIL_RED_AFTER}+ runs in a row: ${red.map(([k, n]) => `${k}=${n}`).join(', ')}`);
    process.exit(1);
  }
}

if (require.main === module) main().catch((e) => { console.error('[app-watch]', e.message); process.exit(1); });
