'use strict';
/**
 * app-health-watch.js (BRO-9582): pure decisions for the iOS app watcher.
 *
 * Tom (Dec 19 2026) heard the app was crashing from someone else: nothing was
 * watching it. The app's Sentry had sent zero reports in 90 days, nobody read
 * App Store reviews, and PostHog was only looked at by hand. The watcher
 * (scripts/app-health-watch.js, about hourly) starts an investigation when:
 *   1. the app probably crashed: a cold start with no backgrounding before it,
 *   2. Sentry gets a new or growing app error (only the app sends "dist"),
 *   3. app analytics go quiet for 24h when they normally arrive every day,
 *   4. a new App Store review or star rating appears (review text included),
 *   5. the watcher itself has been unable to read a source for 6+ hours.
 * What was found and done shows once a day in the morning digest (BRO-9871, app-watch-digest.js);
 * good reviews and star counts go there too, with no investigation. Only 3+ people crashing in a
 * day emails him at once.
 * Everything here is pure so tests can require() it (CLAUDE.md rule 15).
 *
 * Crash signal, and why it works (cross-repo assumption, BroadwayScorecard-app):
 * posthog-react-native captures "Application Opened" only when the client is
 * created, and app/_layout.tsx creates it once per JS runtime (module-level
 * guard; its one reloadAsync, first-launch-update.ts, is read as an update). So a new "Application Opened" whose
 * previous event is not Backgrounded/Installed/Updated means the runtime died
 * while on screen. A 30-day replay (Dec 2026) flagged 6 of 105 cold starts.
 * A swipe-close from the app switcher looks the same (Dec 23: a false "probably
 * crashed" email), so each one is checked against Sentry's session record first
 * (crashVerdict, BRO-9837). Remove this signal if the app ever reloads its JS
 * runtime on purpose while someone is using it.
 *
 * Every alert that describes a problem also files an investigation card and
 * wakes a worker (buildInvestigationCard, investigationActions); its answer is
 * shown in the morning digest.
 */

const { isTerminalStateType } = require('./linear-state-types.js');

const NORMAL_BEFORE_OPEN = new Set([
  'Application Backgrounded',
  'Application Installed',
  'Application Updated',
]);
// Past this gap the phone may simply have died or rebooted; not a crash signal.
const RESTART_MAX_GAP_MS = 24 * 3600 * 1000;
// One crash investigation per this window unless the restarts pile up.
const CRASH_EMAIL_COOLDOWN_MS = 3 * 3600 * 1000;
const CRASH_BURST = 3;
// BRO-9878: iOS fires Backgrounded then Became Active within a second when the
// app is flicked past (switcher, Control Center). The phone then idles and iOS
// closes the app quietly; the last event looks like use but nobody was using it.
const BACKGROUND_FLAP_MAX_GAP_MS = 2000;
// ...and only when the phone then sat unused this long; a restart soon after a
// flap may be a real crash right after coming back, so it stays flagged.
const FLAP_IDLE_MIN_GAP_MS = 30 * 60 * 1000;
// A source unreadable this many runs in a row turns the run red (blips don't).
const FAIL_RED_AFTER = 3;
// ...and this many (about 6 hours) is an alert that the watcher is blind, once a day.
const FAIL_TELL_OWNER_AFTER = 12;

/**
 * One row per launch that sent "Application Opened", set against the last event
 * of the session BEFORE it (BRO-10306). The SDK sends Opened only after
 * Linking.getInitialURL(), so this launch's own events can sort ahead of it and
 * must neither look like a crash nor hide one. An install or update in the same
 * session is reported as the previous event.
 * partition: who counts as one phone. where: event filter (app_launch_timing is
 * always dropped). openedSince: earliest launch wanted.
 * Columns: id, person, ts, build, version, prevEvent, prevTs, sessionId,
 * prevSessionId, prev2Event, prev2Ts.
 */
function launchRowsSql({ partition = 'person_id', where, openedSince, limit }) {
  const w = `OVER (PARTITION BY ${partition} ORDER BY timestamp ROWS BETWEEN 2 PRECEDING AND CURRENT ROW)`;
  const first = (col) => `argMinIf(${col}, at, sid != psid)`;
  // The one restart on purpose (first-launch-update.ts) counts as an update, not a crash.
  const seenAs = "if(event = 'first_launch_update' AND toString(properties.outcome) = 'reloading', 'Application Updated', event)";
  return `SELECT id, person, ts, build, version, prevEvent, prevTs, sid, prevSessionId, prev2Event, prev2Ts FROM (
    SELECT sid, any(who) AS person,
      argMinIf(uid, at, name = 'Application Opened') AS id,
      minIf(at, name = 'Application Opened') AS ts,
      argMinIf(b, at, name = 'Application Opened') AS build,
      argMinIf(v, at, name = 'Application Opened') AS version,
      countIf(name = 'Application Opened') AS opens,
      if(countIf(name IN ('Application Installed', 'Application Updated')) > 0, 'Application Updated', ${first('pe')}) AS prevEvent,
      ${first('pt')} AS prevTs, ${first('psid')} AS prevSessionId,
      ${first('p2e')} AS prev2Event, ${first('p2t')} AS prev2Ts
    FROM (
      SELECT toString(uuid) AS uid, toString(person_id) AS who, timestamp AS at, event AS name,
        toString(properties.$app_build) AS b, toString(properties.$app_version) AS v,
        coalesce(nullIf(toString(properties.$session_id), ''), toString(uuid)) AS sid,
        lagInFrame(coalesce(nullIf(toString(properties.$session_id), ''), toString(uuid))) ${w} AS psid,
        lagInFrame(${seenAs}) ${w} AS pe,
        lagInFrame(timestamp) ${w} AS pt,
        lagInFrame(${seenAs}, 2) ${w} AS p2e,
        lagInFrame(timestamp, 2) ${w} AS p2t
      FROM events
      WHERE ${where} AND event != 'app_launch_timing'
    ) GROUP BY sid
  ) WHERE opens > 0 AND ts >= ${openedSince}
  ORDER BY ts LIMIT ${limit}`;
}

/**
 * rows: PostHog cold starts { id, person, ts, build, version, prevEvent, prevTs }.
 * Returns the ones that look like crashes, oldest first.
 */
// A real phone install always reports its build number. Build '1' is the
// simulator E2E build; no build at all is a non-phone runtime (Dec 19: 40
// "Desktop" events with no build looked like 5 launch crashes, BRO-9582).
function isPhoneBuild(build) {
  const b = build == null ? '' : String(build).trim();
  return b !== '' && b !== '1' && b.toLowerCase() !== 'null';
}

function findCrashRestarts(rows) {
  const out = [];
  for (const r of rows || []) {
    if (!r || !r.prevEvent) continue; // first event we ever saw from them
    if (NORMAL_BEFORE_OPEN.has(r.prevEvent)) continue;
    if (r.prevEvent.startsWith('$')) continue; // SDK bookkeeping ($identify...), not a user action
    if (!isPhoneBuild(r.build)) continue;
    // BRO-9867/10306: the same session id means the previous event came from THIS
    // launch, however long ago. posthog-react-native clears its session id on every
    // init (the app does not set enablePersistSessionIdAcrossRestart), so an id can
    // never survive a restart. "Application Opened" is not always first: the SDK
    // waits on Linking.getInitialURL() before sending it, once 25s after the person
    // was already using the sign-in sheet (BRO-10306).
    if (r.sessionId && r.sessionId === r.prevSessionId) continue;
    const gap = Date.parse(r.ts) - Date.parse(r.prevTs);
    if (!Number.isFinite(gap) || gap < 0 || gap > RESTART_MAX_GAP_MS) continue;
    if (r.prevEvent === 'Application Became Active' && r.prev2Event === 'Application Backgrounded') {
      const flap = Date.parse(r.prevTs) - Date.parse(r.prev2Ts);
      if (flap >= 0 && flap < BACKGROUND_FLAP_MAX_GAP_MS && gap >= FLAP_IDLE_MIN_GAP_MS) continue;
    }
    out.push({ ...r, gapMs: gap });
  }
  return out.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
}

/**
 * Which crashes to report now. Unseen ones only; while crashes were reported in
 * the last 3h, hold them unless 3+ piled up (they go in the next report).
 */
function crashesToSend(crashes, seenIds, lastCrashEmailIso, nowMs) {
  const seen = new Set(seenIds || []);
  const fresh = (crashes || []).filter((c) => !seen.has(c.id));
  if (!fresh.length) return [];
  const recent = lastCrashEmailIso && nowMs - Date.parse(lastCrashEmailIso) < CRASH_EMAIL_COOLDOWN_MS;
  if (recent && fresh.length < CRASH_BURST) return [];
  return fresh;
}

// First build that reports to Sentry from its first second; older ones got the
// address later, so their silence proves nothing.
const FIRST_REPORTING_BUILD = 123;
// The crash report uploads when the app is next opened, so give it time.
const VERDICT_MIN_AGE_MS = 10 * 60 * 1000;
const VERDICT_FINAL_AGE_MS = 2 * 3600 * 1000;
const UNREADABLE_WAIT_MS = 12 * 3600 * 1000;

/**
 * What Sentry's session record says about one restart.
 * sessions: { crashed, abnormal, healthy, errored } for that app version around
 * that time, or null when Sentry could not be read.
 * 'confirmed' | 'closed-by-hand' | 'unknown' | 'wait' (ask again next run).
 */
function crashVerdict(crash, sessions, nowMs) {
  if (crash.lastRunCrashed === true) return 'confirmed';
  // Sessions are counted per app version, not per person. When this phone says
  // its last run did not crash, a crashed session is someone else's; a freeze
  // ('abnormal') is still possible, because the phone only reports crashes.
  const crashed = crash.lastRunCrashed === false ? 0 : (sessions && sessions.crashed) || 0;
  if (crashed + ((sessions && sessions.abnormal) || 0) > 0) return 'confirmed';
  const age = nowMs - Date.parse(crash.ts);
  if (!(Number(crash.build) >= FIRST_REPORTING_BUILD)) return age < VERDICT_MIN_AGE_MS ? 'wait' : 'unknown';
  if (age < VERDICT_FINAL_AGE_MS) return 'wait';
  // BRO-10316: Sentry's records unreadable but the phone itself says its last run
  // did not crash: remember it as closed (3 in a day still raise the frozen alert)
  // instead of filing a card per swipe-close. Keep re-asking for 12h first, so a
  // short outage loses nothing and the restart still falls inside the 24h burst.
  if (!sessions) {
    if (crash.lastRunCrashed !== false) return 'unknown';
    return age < UNREADABLE_WAIT_MS ? 'wait' : 'closed-by-hand';
  }
  return (sessions.healthy || 0) + (sessions.errored || 0) > 0 ? 'closed-by-hand' : 'unknown';
}

/**
 * Which hours of Sentry sessions can speak for one restart (BRO-10510).
 * Sessions are counted per app version, in the hour they started. Normally look
 * back 3h from the last action. When this phone says its last run did not crash
 * and that last action is the app coming to the front, its session started right
 * then: an 'abnormal' session from any other hour belongs to another phone, and
 * counting it filed a crash card for an app iOS had only closed in the background.
 */
function sessionWindow(crash, nowMs) {
  const at = Date.parse(crash.prevTs);
  const end = Math.min(nowMs, Date.parse(crash.ts) + 3600e3);
  // Narrow only on proof of a NEW session: Backgrounded 30s or more before this.
  // Control Center or Face ID also send Became Active, and keep the old session.
  const fresh = crash.prev2Event === 'Application Backgrounded' && at - Date.parse(crash.prev2Ts) >= 30e3;
  if (crash.lastRunCrashed === false && crash.prevEvent === 'Application Became Active' && fresh) {
    return { startMs: at - 60e3, endMs: Math.min(end, at + 60e3) };
  }
  return { startMs: at - 3 * 3600e3, endMs: end };
}

/**
 * Give each restart what the phone itself said on that launch: the app's
 * app_launch_timing event carries last_run_crashed (app versions after Dec 23).
 * launches: [{ person, ts, lastRunCrashed }]
 */
function attachLastRun(crashes, launches) {
  return (crashes || []).map((c) => {
    const at = Date.parse(c.ts);
    const l = (launches || []).find((x) => x.person === c.person && Math.abs(Date.parse(x.ts) - at) < 2 * 60 * 1000);
    return l ? { ...c, lastRunCrashed: l.lastRunCrashed } : c;
  });
}

/**
 * Sort judged restarts ({ ...crash, verdict }) into what to report and what to
 * remember. Restarts closed by hand are only remembered, until 3 of them fall
 * inside 24h: many people closing the app at once can mean a frozen screen.
 * handClosed: [{ id, ts, ... }] remembered so far and not yet reported.
 */
function sortJudged(judged, handClosed, nowMs) {
  const list = judged || [];
  const known = new Set((handClosed || []).map((c) => c.id));
  const hand = [...(handClosed || []), ...list.filter((c) => c.verdict === 'closed-by-hand' && !known.has(c.id))]
    .filter((c) => nowMs - Date.parse(c.ts) < 24 * 3600 * 1000);
  return {
    report: list.filter((c) => c.verdict === 'confirmed' || c.verdict === 'unknown'),
    handClosed: hand,
    frozen: hand.length >= CRASH_BURST ? hand : [],
  };
}

/**
 * Analytics gone quiet: no app events in the last 24h while the 7 full UTC
 * days before normally had events. Alerts at most once per 24h.
 */
function quietAlert({ recentCount, dailyCounts, quietHours, lastAlertIso, nowMs }) {
  if (recentCount > 0) return null;
  const days = (dailyCounts || []).filter((n) => Number.isFinite(n));
  if (days.length < 3) return null;
  const sorted = [...days].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  const activeDays = days.filter((n) => n > 0).length;
  if (median < 10 || activeDays < 5) return null; // sparse use: a quiet day is normal
  if (lastAlertIso && nowMs - Date.parse(lastAlertIso) < 24 * 3600 * 1000) return null;
  return { quietHours, median, activeDays };
}

/**
 * Sentry app issues. New = never seen before (first run with no history: only
 * issues first seen in the last 24h). Growing = 5+ events since the count we
 * last emailed about (or first saw), so slow steady growth still alerts.
 */
function sentryChanges(issues, prev, { nowMs, spikeMin = 5 } = {}) {
  const seen = new Set((prev && prev.seen) || []);
  const alerted = { ...((prev && prev.alerted) || {}) };
  const noHistory = !prev;
  const fresh = [];
  const spikes = [];
  for (const i of issues || []) {
    const n = Number(i.count) || 0;
    if (!seen.has(i.id)) {
      seen.add(i.id);
      alerted[i.id] = n;
      if (!noHistory || nowMs - Date.parse(i.firstSeen) < 24 * 3600 * 1000) fresh.push(i);
    } else if (n < (alerted[i.id] || 0)) {
      alerted[i.id] = n; // 14-day count fell as old events aged out: measure growth from here
    } else if (n - (alerted[i.id] || 0) >= spikeMin) {
      spikes.push({ ...i, added: n - (alerted[i.id] || 0) });
      alerted[i.id] = n;
    }
  }
  return { fresh, spikes, state: { seen: [...seen].slice(-1000), alerted } };
}

/** Apple's public review feed (one storefront) to plain review objects. */
function parseRssReviews(json, country) {
  let entries = json && json.feed && json.feed.entry;
  if (!entries) return [];
  if (!Array.isArray(entries)) entries = [entries];
  const lab = (o) => (o && typeof o.label === 'string' ? o.label : '');
  return entries
    .filter((e) => e && e['im:rating']) // old feeds lead with an entry for the app itself
    .map((e) => ({
      id: `${country}:${lab(e.id)}`,
      country,
      rating: Number(lab(e['im:rating'])) || 0,
      title: lab(e.title),
      body: lab(e.content),
      author: lab(e.author && e.author.name),
      version: lab(e['im:version']),
      updated: lab(e.updated),
    }));
}

/** A feed answer counts as read when it is Apple's feed shape, reviews or not. */
function isFeedShape(json) {
  return !!(json && typeof json === 'object' && json.feed && typeof json.feed === 'object');
}

/**
 * New reviews since the seen list. A storefront whose feed has never been read
 * (first run, lost memory, or a feed that failed until now) only counts reviews
 * from the last 3 days, so old reviews are never emailed as if they were new.
 * newFeeds: countries never read before (firstRun: true = all of them).
 */
function newReviews(reviews, seenIds, { firstRun = false, newFeeds = [], nowMs }) {
  const seen = new Set(seenIds || []);
  const fresh = new Set(newFeeds);
  return (reviews || []).filter((r) => {
    if (seen.has(r.id)) return false;
    if (firstRun || fresh.has(r.country)) return nowMs - Date.parse(r.updated) < 3 * 86400 * 1000;
    return true;
  });
}

/** Seen review ids to keep: everything still in the feeds, plus the newest others. */
function nextReviewSeen(prevSeen, feedIds, cap = 500) {
  const feed = new Set(feedIds);
  const others = (prevSeen || []).filter((id) => !feed.has(id));
  const keep = Math.max(0, cap - feed.size);
  return [...(keep ? others.slice(-keep) : []), ...feed]; // slice(-0) would keep everything
}

/**
 * Star-only ratings show up only as a count change on the store listing.
 * prev/cur: { <country>: { count, average } }. Only storefronts that answered
 * both times are compared, so one storefront failing never looks like a change.
 */
function ratingChange(prev, cur) {
  if (!prev || !cur) return null;
  let from = 0; let to = 0; let weighted = 0; let moved = false;
  for (const cc of Object.keys(cur)) {
    if (!prev[cc]) continue;
    from += prev[cc].count;
    to += cur[cc].count;
    weighted += cur[cc].average * cur[cc].count;
    if (prev[cc].count !== cur[cc].count) moved = true; // +1 in one store and -1 in another still counts
  }
  if (!moved) return null;
  return { from, to, average: to ? weighted / to : 0 };
}

/** Per-source failure streaks. failedNow: { name: true|false }. */
function failureStreaks(prev, failedNow) {
  const out = { ...(prev || {}) };
  for (const [name, failed] of Object.entries(failedNow)) out[name] = failed ? (out[name] || 0) + 1 : 0;
  return out;
}

const SOURCE_WORDS = { posthog: 'app analytics (crash detection)', sentry: 'the app error reports', apple: "Apple's App Store review feed" };

/**
 * Sources to report as unreadable (6h+), at most once a day each.
 * toldAt: { source: iso } of the last time each was reported.
 * Returns { names (Tom's words), keys (source names) }.
 */
function blindSources(streaks, toldAt, nowMs) {
  const told = (toldAt && typeof toldAt === 'object') ? toldAt : {};
  const keys = Object.entries(streaks || {})
    .filter(([name, n]) => n >= FAIL_TELL_OWNER_AFTER && !(told[name] && nowMs - Date.parse(told[name]) < 24 * 3600 * 1000))
    .map(([name]) => name);
  return { keys, names: keys.map((k) => SOURCE_WORDS[k] || k) };
}

const safeUrl = (u) => (/^https:\/\//i.test(String(u || '')) ? String(u) : '');

const LOW_REVIEW_STARS = 3;
/** The findings that describe a problem (a good review or a new star count does not). */
function problemsIn(found) {
  return {
    crashes: found.crashes || [], frozen: found.frozen || [],
    errors: [...(found.sentryFresh || []), ...(found.sentrySpikes || [])],
    quiet: found.quiet || null, blind: found.blind || [],
    lowReviews: (found.reviews || []).filter((r) => r.rating > 0 && r.rating <= LOW_REVIEW_STARS),
  };
}
const hasProblem = (p) => !!(p.crashes.length || p.frozen.length || p.errors.length || p.quiet || p.blind.length || p.lowReviews.length);

/**
 * Ids of the problems alone, so a good review arriving between two tries is not a new problem.
 * The hash of these names the investigation card, so the format must not change.
 */
function problemIds(found) {
  const p = problemsIn(found);
  return [
    ...p.lowReviews.map((r) => r.id),
    ...p.crashes.map((c) => c.id),
    ...p.frozen.map((c) => `hand:${c.id}`),
    // Fresh issues by id alone: a retry after a crash mid-run sees a higher count, and must not look like news.
    ...(found.sentryFresh || []).map((i) => `s:${i.id}`), ...(found.sentrySpikes || []).map((i) => `s:${i.id}:${i.count}`),
    ...(p.quiet ? [`quiet:${p.quiet.median}`] : []),
    ...(p.blind.length ? [`blind:${p.blind.join(',')}`] : []),
  ];
}

// The one thing that still emails Tom at once (BRO-9871): several people crashing on the same day.
const EMERGENCY_PEOPLE = 3;
const DAY_MS = 24 * 3600 * 1000;
/** Restarts of the last 24h that crashed or may have, one row per person. PURE. */
function recentCrashers(prev, judged, nowMs) {
  const byWho = new Map();
  const rows = [...(prev || []), ...judged.filter((c) => c.verdict === 'confirmed' || c.verdict === 'unknown').map((c) => ({ ts: c.ts, who: hashOf([c.person]) }))];
  for (const r of rows) if (nowMs - Date.parse(r.ts) < DAY_MS && !(byWho.get(r.who) > r.ts)) byWho.set(r.who, r.ts);
  return [...byWho].map(([who, ts]) => ({ ts, who }));
}
const isEmergency = (crashers, lastAt, nowMs) => crashers.length >= EMERGENCY_PEOPLE && !(lastAt && nowMs - Date.parse(lastAt) < DAY_MS);

/** What the emergency email may say about an investigation: 'started' only for the hour after a worker was
 *  asked for; later the card may be in progress or paused, so it only says one is open. PURE. */
const investigationStatus = (inv, nowMs) => (!inv.wokenAt ? 'queued' : nowMs - Date.parse(inv.wokenAt) < 3600000 ? 'started' : 'open');

/** What the emergency email says is being done, by status. inbox-review.js CRASH_HANDLED reads these
 *  sentences to know a card exists; its test walks every key here, so reword both together. */
const EMERGENCY_DOING = {
  started: 'Claude starts on it within the hour.',
  open: 'Claude already has an investigation open on it.',
  queued: 'Claude starts on it within two hours.',
  done: 'Claude has already looked into it.',
  off: 'Automatic investigations are switched off, so nobody is looking into it yet.',
  failed: 'Claude could not start on it yet and keeps trying every hour.',
};

/** The emergency email, for one of the EMERGENCY_DOING statuses. PURE. */
function buildEmergencyEmail({ people, status }) {
  const doing = EMERGENCY_DOING[status] || EMERGENCY_DOING.failed;
  return {
    subject: `iPhone app: ${people} people had crashes in the last day`,
    html: `<div style="font-family:-apple-system,Helvetica,Arial,sans-serif;font-size:16px;line-height:1.45;color:#111;max-width:600px">
<p style="margin:0 0 12px"><b>${people} different people had the iPhone app crash, or probably crash, in the last 24 hours.</b></p>
<p style="margin:0 0 12px">${status === 'off' ? '' : 'Nothing for you to do. '}${doing}</p>
<p style="margin:0;color:#555">The next morning digest will say what it was and what was fixed. You get this kind of email at most once a day.</p></div>`,
  };
}

const hashOf = (ids) => require('crypto').createHash('sha1').update(ids.join('|')).digest('hex').slice(0, 12);

const NEWS_KEEP_MS = 7 * DAY_MS;
/** Reviews and star counts for the next digest, kept a week. PURE. */
function addNews(prev, { reviews = [], rating = null, uninvestigated = '' }, nowIso) {
  const keep = (prev || []).filter((n) => Date.parse(nowIso) - Date.parse(n.at) < NEWS_KEEP_MS);
  if (reviews.length || rating || uninvestigated) keep.push({ at: nowIso, ...(uninvestigated && { uninvestigated }), reviews: reviews.map(({ country, rating: stars, title, body }) => ({ country, rating: stars, title, body })), rating });
  return keep.slice(-20);
}

const oneLine = (v) => String(v == null ? '' : v).replace(/[\r\n]+/g, ' ').trim();
/** Words for one alert, used in the card title and in the morning digest. */
function problemWords(p) {
  const n = (k, one, many) => `${k} ${k === 1 ? one : many}`;
  const bits = [];
  if (p.crashes.length) bits.push(p.crashes.every((c) => c.verdict === 'confirmed') ? n(p.crashes.length, 'crash', 'crashes') : n(p.crashes.length, 'possible crash', 'possible crashes'));
  if (p.frozen.length) bits.push(`the app closed and reopened ${p.frozen.length} times in a day`);
  if (p.errors.length) bits.push(n(p.errors.length, 'app error', 'app errors'));
  if (p.quiet) bits.push('no app analytics');
  if (p.lowReviews.length) bits.push(n(p.lowReviews.length, 'low App Store review', 'low App Store reviews'));
  if (p.blind.length) bits.push('the app watcher being partly blind');
  return bits.join(', ');
}

/**
 * The card a worker picks up straight away. It borrows the daily inbox
 * reviewer's key and close format, so the Done gate already knows its check.
 * Never carries review text; the card points at the store page instead.
 */
function buildInvestigationCard({ found, key, nowIso, drill = false }) {
  const p = problemsIn(found);
  const what = drill ? 'a practice run of the alert hand-off' : problemWords(p);
  const command = `node scripts/lib/inbox-review-resolution.js --key=${key}`;
  const crashLine = (c) => `- ${c.ts}: version ${oneLine(c.version)} build ${oneLine(c.build)}, person ${oneLine(c.person)}, last action "${oneLine(c.prevEvent)}" at ${c.prevTs}, reopened ${Math.round(c.gapMs / 1000)}s later (${c.verdict === 'confirmed' ? 'Sentry recorded a crashed or abnormal session in this version around then' : c.verdict === 'closed-by-hand' ? 'Sentry recorded no crash' : 'Sentry could not say'})`;
  const description = [
    'START-NOW: the owner wants every app alert looked into immediately, without having to ask (BRO-9837).',
    'START-NOW-READY: filed whole by scripts/app-health-watch.js.',
    `inbox-review-key: inbox-review:issue:${key}`,
    '',
    ...(drill ? ['This is a practice run. Nothing is wrong with the app. Check that you can read the app repo checkout, app events in PostHog and app errors in Sentry, change nothing, and close the card saying which of the three worked.'] : [
      `The iPhone app watcher found: ${what} (${nowIso}).`,
      ...(p.crashes.length || p.frozen.length ? ['', 'Restarts:', ...[...p.crashes, ...p.frozen].map(crashLine)] : []),
      ...(p.errors.length ? ['', 'Error reports:', ...p.errors.map((i) => `- ${oneLine(i.title)} (${i.count} events, ${i.userCount || 0} people): ${safeUrl(i.permalink)}`)] : []),
      ...(p.quiet ? ['', `No events from phones in ${p.quiet.quietHours}h; a normal day has about ${p.quiet.median}. Tell a slow day apart from a broken analytics key or a bad release.`] : []),
      ...(p.lowReviews.length ? ['', `Low reviews: ${p.lowReviews.map((r) => `${r.rating} stars, ${oneLine(r.country).toUpperCase()} store, version ${oneLine(r.version) || '?'}, ${r.updated}`).join('; ')}. Read them in Apple's public feed: https://itunes.apple.com/<country>/rss/customerreviews/page=1/id=6760090370/sortby=mostrecent/json. Do not copy the text here. Fix any problem they describe; never reply to the reviewer.`] : []),
      ...(p.blind.length ? ['', `The watcher could not read: ${p.blind.join(', ')} for 6+ hours. Read the App Health Watch run log.`] : []),
      '',
      'How to look: scripts/lib/posthog-query.js (that person\'s events around the time, $lib = posthog-react-native), Sentry issues with a dist (only the app sends one) and the Sentry sessions endpoint for the version. Say what is proven and what is a guess.',
      'If the app has a bug, fix it at the root in BroadwayScorecard-app and ship it as that repo says. If nothing is wrong, say so, and if the alert was false fix scripts/lib/app-health-watch.js so it stops.',
    ]),
    '',
    'Run the VERIFY below from the Broadwayscore checkout, also when the fix is in the app repo.',
    '',
    '## Acceptance criteria',
    '- The cause is named with the evidence for it.',
    '- The app is fixed and shipped, or the alert is shown to be harmless.',
    `- The close comment has a line starting \`INBOX-RESOLUTION:\`. That line is shown in the owner's next morning digest word for word. Write two or three plain sentences: what happened, whether people were affected, what was fixed and when phones get it. No ids, file names or jargon.`,
    '',
    `VERIFY: ${command}`,
  ].join('\n');
  return { title: `From the inbox: iOS app watch: ${what} (${nowIso.slice(0, 16).replace('T', ' ')} UTC)`, description, what };
}

const REWAKE_AFTER_MS = 2.5 * 3600 * 1000;
const MAX_WAKES = 12;
/**
 * What to do about each open investigation (the answer itself is read by the morning digest).
 * list: [{ id, what, filedAt, wokenAt, wakes }]
 * cards: { id: { stateType } }; a missing card means "could not read", keep it.
 */
function investigationActions(list, cards, nowMs) {
  const out = { closed: [], rewake: [], open: [] };
  for (const inv of list || []) {
    const card = (cards || {})[inv.id];
    if (card && isTerminalStateType(card.stateType)) { out.closed.push(inv); continue; }
    out.open.push(inv);
    if (card && card.stateType === 'unstarted' && (inv.wakes || 0) < MAX_WAKES && !(nowMs - Date.parse(inv.wokenAt) < REWAKE_AFTER_MS)) out.rewake.push(inv);
  }
  return out;
}

/** The newest INBOX-RESOLUTION line in a card's comments, without the label. */
function resolutionText(comments) {
  const { stripCode } = require('../../src/lib/owner-decision-link.js'); // same reading as the Done gate's check
  const lines = [...(comments || [])].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
    .flatMap((c) => stripCode(c.body || '')).map((l) => l.trim()).filter((l) => /^INBOX-RESOLUTION:/.test(l));
  return lines.length ? lines[lines.length - 1].slice('INBOX-RESOLUTION:'.length).replace(/\\([*_`[\]()#.!-])/g, '$1').trim() : '';
}

module.exports = {
  isPhoneBuild, sessionWindow, crashVerdict, attachLastRun, sortJudged, FIRST_REPORTING_BUILD,
  problemsIn, problemIds, hasProblem, problemWords, buildInvestigationCard, investigationActions, resolutionText,
  hashOf, recentCrashers, isEmergency, investigationStatus, EMERGENCY_DOING, buildEmergencyEmail, addNews,
  NORMAL_BEFORE_OPEN, RESTART_MAX_GAP_MS, CRASH_EMAIL_COOLDOWN_MS, CRASH_BURST, FAIL_RED_AFTER, FAIL_TELL_OWNER_AFTER,
  launchRowsSql, findCrashRestarts, crashesToSend, quietAlert, sentryChanges,
  parseRssReviews, isFeedShape, newReviews, nextReviewSeen, ratingChange,
  failureStreaks, blindSources,
};
