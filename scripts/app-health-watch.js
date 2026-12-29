#!/usr/bin/env node
'use strict';
/**
 * app-health-watch.js (BRO-9582): watches for iOS app crashes, app
 * errors, analytics going quiet, and new App Store reviews.
 * Decisions live in scripts/lib/app-health-watch.js.
 *
 * State (what was already reported) is a small JSON file the workflow keeps in
 * the Actions cache: --state=<path>. A missing file means first run.
 *
 * Usage:
 *   node scripts/app-health-watch.js --state=app-watch-state.json        # live
 *   node scripts/app-health-watch.js --dry-run [--state=...]             # prints counts, sends nothing
 *   node scripts/app-health-watch.js --dry-run --print-card              # local only: prints the investigation card
 *
 * A problem files one investigation card and asks for a board worker within the hour (BRO-9837).
 * Tom sees each alert and its answer in the next morning digest, never one email
 * per alert (BRO-9871). The one exception, 3+ people crashing within a day, emails
 * him right away, at most once a day. --drill runs only that part,
 * with a practice card (needs --state). Off switch: APP_WATCH_INVESTIGATE=false.
 *
 * Env: POSTHOG_PERSONAL_API_KEY, SENTRY_AUTH_TOKEN (+ SENTRY_ORG), RESEND_API_KEY, OWNER_EMAIL,
 * LINEAR_API_KEY, and for the wake BOARD_WORKER_WAKE_ENABLED + GITHUB_TOKEN.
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
const DRILL = flag('drill');
const INVESTIGATE = process.env.APP_WATCH_INVESTIGATE !== 'false';
const SENTRY_PROJECT_ID = '4510890285400064';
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
    SELECT id, person, ts, build, version, prevEvent, prevTs, sessionId, prevSessionId, prev2Event, prev2Ts FROM (
      SELECT toString(uuid) AS id, toString(person_id) AS person, timestamp AS ts, event,
        toString(properties.$app_build) AS build, toString(properties.$app_version) AS version,
        toString(properties.$session_id) AS sessionId,
        lagInFrame(toString(properties.$session_id)) OVER (PARTITION BY person_id ORDER BY timestamp ROWS BETWEEN 2 PRECEDING AND CURRENT ROW) AS prevSessionId,
        lagInFrame(event) OVER (PARTITION BY person_id ORDER BY timestamp ROWS BETWEEN 2 PRECEDING AND CURRENT ROW) AS prevEvent,
        lagInFrame(timestamp) OVER (PARTITION BY person_id ORDER BY timestamp ROWS BETWEEN 2 PRECEDING AND CURRENT ROW) AS prevTs,
        lagInFrame(event, 2) OVER (PARTITION BY person_id ORDER BY timestamp ROWS BETWEEN 2 PRECEDING AND CURRENT ROW) AS prev2Event,
        lagInFrame(timestamp, 2) OVER (PARTITION BY person_id ORDER BY timestamp ROWS BETWEEN 2 PRECEDING AND CURRENT ROW) AS prev2Ts
      FROM events
      WHERE timestamp > now() - INTERVAL 2 DAY
        AND properties.$lib = 'posthog-react-native'
        AND properties.$app_build IS NOT NULL AND toString(properties.$app_build) NOT IN ('', '1')
        -- the launch-timing event can land just before Application Opened in the
        -- same launch; it says nothing about how the previous session ended
        AND event != 'app_launch_timing'
    ) WHERE event = 'Application Opened' AND ts > now() - INTERVAL 46 HOUR
    ORDER BY ts LIMIT 10000`); // PostHog returns only 100 rows unless told otherwise
  return (rows || []).map(([id, person, ts, build, version, prevEvent, prevTs, sessionId, prevSessionId, prev2Event, prev2Ts]) => ({
    id, person, ts: toIso(ts), build, version, prevEvent: prevEvent || '', prevTs: toIso(prevTs),
    prev2Event: prev2Event || '', prev2Ts: prev2Ts ? toIso(prev2Ts) : '',
    sessionId: sessionId && sessionId !== 'null' ? sessionId : '', prevSessionId: prevSessionId && prevSessionId !== 'null' ? prevSessionId : '',
  }));
}

/** What phones said on launch about how their previous run ended. */
async function launchReports() {
  const { phQuery } = require('./lib/posthog-query');
  const rows = await phQuery(`
    SELECT toString(person_id), timestamp, toString(properties.last_run_crashed) FROM events
    WHERE timestamp > now() - INTERVAL 2 DAY AND event = 'app_launch_timing'
      AND toString(properties.last_run_crashed) IN ('true', 'false')
    ORDER BY timestamp LIMIT 10000`);
  return (rows || []).map(([person, ts, v]) => ({ person, ts: toIso(ts), lastRunCrashed: v === 'true' }));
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

/**
 * Sessions of the app version this restart came from, by how they ended, around
 * the restart. Sentry counts a session in the hour it STARTED, so look back 3h
 * from the last action. Null when it can't be read.
 */
async function sentrySessions(crash, nowMs) {
  if (!process.env.SENTRY_AUTH_TOKEN) return null;
  const org = process.env.SENTRY_ORG || 'broadway-scorecard';
  const day = (ms) => new Date(ms).toISOString().slice(0, 19);
  const params = new URLSearchParams({
    project: SENTRY_PROJECT_ID, interval: '1h', field: 'sum(session)', groupBy: 'session.status',
    start: day(Date.parse(crash.prevTs) - 3 * 3600e3), end: day(Math.min(nowMs, Date.parse(crash.ts) + 3600e3)),
    query: `release:"com.broadwayscorecard.app@${crash.version}+${crash.build}"`,
  });
  try {
    const res = await fetch(`https://sentry.io/api/0/organizations/${org}/sessions/?${params}`, {
      headers: { Authorization: `Bearer ${process.env.SENTRY_AUTH_TOKEN}` }, signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const { groups } = await res.json();
    if (!Array.isArray(groups)) throw new Error('unexpected answer');
    return Object.fromEntries(groups.map((g) => [g.by['session.status'], Number(g.totals['sum(session)']) || 0]));
  } catch (e) { log(`sentry sessions: ${e.message}`); return null; }
}

/** File the card and start a worker on it. Returns the investigation to remember. */
async function startInvestigation({ card, key, nowIso, drill = false }) {
  const { createLinearIssue } = require('./lib/linear-issue-create.js');
  const unpickable = require('./lib/cloud-worker-pick.js').startNowUnpickableReason({ ...card, priority: 2, mode: 'dispatch' });
  if (unpickable) throw new Error(`no worker would take the card (${unpickable.reason})`);
  // A run that died after filing left the card but no memory of it: use that card.
  const marker = require('./lib/inbox-review-resolution.js').keyFromSlug(key);
  const [twin] = await require('./lib/linear-client.js').listIssuesByProvenance({ since: new Date(Date.parse(nowIso) - 7 * 86400e3).toISOString(), descriptionMarkers: [marker] });
  const { issue } = twin ? { issue: twin } : await createLinearIssue({
    title: card.title, description: card.description, dispatch: true, priority: 2, model: 'opus',
    source: 'app-health-watch', newAnyway: 'each app alert gets its own investigation; the watcher remembers which it filed',
  });
  if (!/^BRO-\d+$/.test(String(issue && issue.identifier))) throw new Error('Linear returned no card');
  const inv = { id: issue.identifier, key, what: card.what, filedAt: nowIso, wokenAt: null, wakes: 0, ...(drill && { drill: true }) };
  await wake(inv, nowIso);
  return inv;
}

async function wake(inv, nowIso) {
  const w = await require('./lib/board-worker-wake.js').requestWake({ reason: `app-watch ${inv.id}` });
  if (w.requested) { inv.wokenAt = nowIso; inv.wakes = (inv.wakes || 0) + 1; }
  log(`investigation ${inv.id}: ${w.requested ? 'worker start requested' : `worker not requested (${w.why})`}`);
}

/** Open investigations: forget the closed ones, wake again when nobody took one. */
async function followUp(state, nowIso) {
  const list = state.investigations || [];
  if (!list.length || !process.env.LINEAR_API_KEY) return;
  const linear = require('./lib/linear-client.js');
  const cards = {};
  for (const inv of list) {
    try {
      const issue = await linear.getIssue(inv.id);
      if (issue && issue.state) cards[inv.id] = { stateType: issue.state.type };
    } catch (e) { log(`investigation ${inv.id}: could not read (${e.message})`); }
  }
  const act = L.investigationActions(list, cards, Date.parse(nowIso));
  log(`investigations: ${list.length} open, ${act.closed.length} closed, ${act.rewake.length} to wake again`);
  if (DRY) return;
  for (const inv of INVESTIGATE ? act.rewake : []) await wake(inv, nowIso);
  state.investigations = act.open;
}

const EMERGENCY_KEY = 'app:crashing-now';
/** Several people crashing on one day: the only thing here that emails Tom at once. */
async function sendEmergency({ people, status, nowIso }) {
  // Same allowlist as every other page; taking the key off it switches this email off.
  if (!require('./lib/page-worthy-alerts.js').isPageWorthy(EMERGENCY_KEY)) { log('emergency email is switched off'); return; }
  const to = process.env.OWNER_EMAIL;
  if (!to) throw new Error('OWNER_EMAIL not set');
  const { sendOwnerEmail } = require('./lib/owner-email-send');
  const { id } = await sendOwnerEmail({ fromName: 'BWSC App Watch', ...L.buildEmergencyEmail({ people, status }), to, keyPrefix: 'app-crashing', weekKey: nowIso.slice(0, 10) });
  log(`emailed Tom: ${people} people crashed within a day (${id})`);
}

const saveState = (state) => { if (STATE_PATH && !DRY) fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2)); };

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
  const found = { crashes: [], frozen: [], quiet: null, sentryFresh: [], sentrySpikes: [], sentryUrl: '', reviews: [], rating: null, blind: [] };
  const failed = { posthog: false, sentry: false, apple: false };
  let emergency = 0; // people, when enough of them crashed within a day
  if (DRILL) {
    if (!INVESTIGATE || !STATE_PATH) throw new Error('--drill needs --state and investigations switched on');
    const key = `app-watch-drill-${now}`;
    const card = L.buildInvestigationCard({ found, key, nowIso, drill: true });
    if (DRY) { log(`DRY RUN: would file "${card.title}"`); return; }
    state.investigations = [...(state.investigations || []), await startInvestigation({ card, key, nowIso, drill: true })];
    state.lastRunAt = prev?.lastRunAt;
    saveState(state);
    return;
  }
  const after = []; // state changes that only stick once the findings are filed (or queued in state)

  if (process.env.POSTHOG_PERSONAL_API_KEY) {
    try {
      const crashes = L.findCrashRestarts(await posthogCrashes());
      // No memory yet: only the last 2h is news; remember the rest silently.
      const seen = prev?.crashSeen || crashes.filter((c) => now - Date.parse(c.ts) >= 2 * 3600e3).map((c) => c.id);
      const judged = [];
      const open = crashes.filter((x) => !seen.includes(x.id));
      for (const c of L.attachLastRun(open, open.length ? await launchReports() : [])) judged.push({ ...c, verdict: L.crashVerdict(c, await sentrySessions(c, now), now) });
      const sorted = L.sortJudged(judged, prev?.handClosed, now);
      const closedByHand = judged.filter((c) => c.verdict === 'closed-by-hand').map((c) => c.id);
      state.crashSeen = [...seen, ...closedByHand].slice(-2000);
      state.handClosed = sorted.handClosed;
      found.frozen = sorted.frozen;
      if (found.frozen.length) after.push(() => { state.handClosed = []; });
      found.crashes = L.crashesToSend(sorted.report, seen, prev?.crashSeen ? prev?.lastCrashEmailAt : null, now);
      state.recentCrashers = L.recentCrashers(prev?.recentCrashers, judged, now);
      if (L.isEmergency(state.recentCrashers, prev?.emergencyAt, now)) {
        emergency = state.recentCrashers.length;
        found.crashes = sorted.report.filter((c) => !seen.includes(c.id)); // no 3h wait for these
      }
      delete state.crashWatermark;
      if (found.crashes.length) {
        after.push(() => {
          state.crashSeen = [...state.crashSeen, ...found.crashes.map((c) => c.id)].slice(-2000);
          state.lastCrashEmailAt = nowIso;
        });
      }
      const tally = (v) => judged.filter((c) => c.verdict === v).length;
      log(`restarts not yet handled: ${judged.length} (${tally('confirmed')} crash confirmed, ${tally('closed-by-hand')} closed by hand, ${tally('unknown')} unknown, ${tally('wait')} waiting for the crash reporter)`);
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

  const problem = L.hasProblem(L.problemsIn(found));
  // Overwritten below when this run files something; a retried emergency email reads what is open.
  let status = !INVESTIGATE ? 'off' : (state.unfiled || []).length ? 'failed' : !(state.investigations || []).length ? 'done' : L.investigationStatus(state.investigations.at(-1), Date.parse(nowIso));
  if (DRY) {
    log(`DRY RUN: ${problem ? `would start an investigation (${L.problemIds(found).length} findings)` : 'no problems'}; ${found.reviews.length} reviews${found.rating ? ' and a star count change' : ''} for the digest; ${emergency ? `would email Tom now (${emergency} people)` : 'no emergency email'}`);
    if (flag('print-card') && problem) console.log(L.buildInvestigationCard({ found, key: 'app-watch-preview', nowIso }));
    return;
  }
  if (problem && INVESTIGATE) {
    const hash = L.hashOf(L.problemIds(found));
    const key = `app-watch-${nowIso.slice(0, 10)}-${hash}`;
    const known = [...(state.investigations || []), ...(state.unfiled || [])].find((i) => i.key.endsWith(`-${hash}`));
    if (!known) {
      const card = L.buildInvestigationCard({ found, key, nowIso });
      try {
        const inv = await startInvestigation({ card, key, nowIso });
        state.investigations = [...(state.investigations || []), inv];
        status = L.investigationStatus(inv, Date.parse(nowIso));
      } catch (e) {
        log(`investigation not filed: ${e.message}`);
        state.unfiled = [...(state.unfiled || []), { key, card, tries: 1 }].slice(-10);
        status = 'failed';
      }
    } else status = known.id ? L.investigationStatus(known, Date.parse(nowIso)) : 'failed';
  } else if (!problem) log('no problems');
  // Investigations switched off: the digest still has to say the alert happened.
  const uninvestigated = problem && !INVESTIGATE ? L.problemWords(L.problemsIn(found)) : '';
  state.news = L.addNews(prev?.news, { ...found, uninvestigated }, nowIso);
  for (const fn of after) fn();
  saveState(state); // before the email: a failed send must not file or wake twice

  let emergencyError = null;
  if (emergency) {
    try { await sendEmergency({ people: emergency, status, nowIso }); state.emergencyAt = nowIso; saveState(state); }
    catch (e) { emergencyError = e; } // emergencyAt stays unset, so the next run tries again
  }

  // Alerts whose card could not be filed last time, then the open ones.
  for (const u of !INVESTIGATE ? [] : (prev?.unfiled || [])) {
    try {
      const inv = await startInvestigation({ card: u.card, key: u.key, nowIso });
      state.investigations = [...(state.investigations || []), inv];
      state.unfiled = state.unfiled.filter((x) => x.key !== u.key);
      saveState(state);
    } catch (e) {
      log(`investigation still not filed: ${e.message}`);
      state.unfiled = state.unfiled.map((x) => (x.key === u.key ? { ...x, tries: (x.tries || 1) + 1 } : x));
    }
  }
  let followUpError = null;
  try { await followUp(state, nowIso); } catch (e) { followUpError = e; }
  saveState(state);
  if (followUpError) throw followUpError;
  if (emergencyError) throw new Error(`emergency email not sent: ${emergencyError.message}`);
  const stuck = (state.unfiled || []).filter((u) => (u.tries || 1) >= L.FAIL_RED_AFTER);
  if (stuck.length) throw new Error(`${stuck.length} alert(s) could not be filed for ${L.FAIL_RED_AFTER}+ runs`);
  const red = Object.entries(state.failStreaks).filter(([, n]) => n >= L.FAIL_RED_AFTER);
  if (red.length) {
    // State is saved; a red run reaches the failure notifier (digest, not Tom's inbox).
    console.error(`[app-watch] sources failing ${L.FAIL_RED_AFTER}+ runs in a row: ${red.map(([k, n]) => `${k}=${n}`).join(', ')}`);
    process.exit(1);
  }
}

if (require.main === module) main().catch((e) => { console.error('[app-watch]', e.message); process.exit(1); });
