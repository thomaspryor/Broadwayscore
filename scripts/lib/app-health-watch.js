'use strict';
/**
 * app-health-watch.js (BRO-9582): pure decisions for the iOS app watcher.
 *
 * Tom (Dec 19 2026) heard the app was crashing from someone else: nothing was
 * watching it. The app's Sentry had sent zero reports in 90 days, nobody read
 * App Store reviews, and PostHog was only looked at by hand. The watcher
 * (scripts/app-health-watch.js, every 30 min) emails him when:
 *   1. the app probably crashed: a cold start with no backgrounding before it,
 *   2. Sentry gets a new or growing app error (only the app sends "dist"),
 *   3. app analytics go quiet for 24h when they normally arrive every day,
 *   4. a new App Store review or star rating appears (review text included),
 *   5. the watcher itself has been unable to read a source for 6+ hours.
 * Everything here is pure so tests can require() it (CLAUDE.md rule 15).
 *
 * Crash signal, and why it works (cross-repo assumption, BroadwayScorecard-app):
 * posthog-react-native captures "Application Opened" only when the client is
 * created, and app/_layout.tsx creates it once per JS runtime (module-level
 * guard; the app never calls reloadAsync). So a new "Application Opened" whose
 * previous event is not Backgrounded/Installed/Updated means the runtime died
 * while on screen. A 30-day replay (Dec 2026) flagged 6 of 105 cold starts.
 * A swipe-close from the app switcher looks the same (Dec 23: a false "probably
 * crashed" email), so each one is checked against Sentry's session record first
 * (crashVerdict, BRO-9837). Remove this signal if the app ever reloads its JS
 * runtime on purpose.
 *
 * Every alert that describes a problem also files an investigation card and
 * wakes a worker; its answer is emailed to Tom (buildInvestigationCard,
 * investigationActions).
 */

const { isTerminalStateType } = require('./linear-state-types.js');

const NORMAL_BEFORE_OPEN = new Set([
  'Application Backgrounded',
  'Application Installed',
  'Application Updated',
]);
// Past this gap the phone may simply have died or rebooted; not a crash signal.
const RESTART_MAX_GAP_MS = 24 * 3600 * 1000;
// One crash email per this window unless the restarts pile up.
const CRASH_EMAIL_COOLDOWN_MS = 3 * 3600 * 1000;
const CRASH_BURST = 3;
const SAME_LAUNCH_MAX_GAP_MS = 2000;
// BRO-9878: iOS fires Backgrounded then Became Active within a second when the
// app is flicked past (switcher, Control Center). The phone then idles and iOS
// closes the app quietly; the last event looks like use but nobody was using it.
const BACKGROUND_FLAP_MAX_GAP_MS = 2000;
// ...and only when the phone then sat unused this long; a restart soon after a
// flap may be a real crash right after coming back, so it stays flagged.
const FLAP_IDLE_MIN_GAP_MS = 30 * 60 * 1000;
// A source unreadable this many runs in a row turns the run red (blips don't).
const FAIL_RED_AFTER = 3;
// ...and this many (about 6 hours) tells Tom the watcher is blind, once a day.
const FAIL_TELL_OWNER_AFTER = 12;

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
    // BRO-9867: the same session id means the previous event came from THIS launch
    // (a link or notification opened straight onto a show and its events sorted
    // just before Application Opened), so it says nothing about how a run ended.
    // Only within a second or two: a crash plus relaunch cannot be that fast, and the
    // SDK may reuse a session id across a real restart (30 days: 197 of 200 odd
    // restarts had a new id, the other 3 are the launch case).
    const gap = Date.parse(r.ts) - Date.parse(r.prevTs);
    if (r.sessionId && r.sessionId === r.prevSessionId && gap >= 0 && gap < SAME_LAUNCH_MAX_GAP_MS) continue;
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
 * Which crashes to email now. Unseen ones only; while a crash email went out
 * in the last 3h, hold them unless 3+ piled up (they go in the next email).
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
  return sessions && (sessions.healthy || 0) + (sessions.errored || 0) > 0 ? 'closed-by-hand' : 'unknown';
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
 * Sources Tom should hear are unreadable (6h+), at most once a day each.
 * toldAt: { source: iso } of the last time each was in an email.
 * Returns { names (Tom's words), keys (source names) }.
 */
function blindSources(streaks, toldAt, nowMs) {
  const told = (toldAt && typeof toldAt === 'object') ? toldAt : {};
  const keys = Object.entries(streaks || {})
    .filter(([name, n]) => n >= FAIL_TELL_OWNER_AFTER && !(told[name] && nowMs - Date.parse(told[name]) < 24 * 3600 * 1000))
    .map(([name]) => name);
  return { keys, names: keys.map((k) => SOURCE_WORDS[k] || k) };
}

const esc = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const safeUrl = (u) => (/^https:\/\//i.test(String(u || '')) ? String(u) : '');
const stars = (n) => '★'.repeat(Math.max(0, Math.min(5, n))) + '☆'.repeat(Math.max(0, 5 - Math.min(5, n)));

// What the person was doing, in words Tom reads (PostHog event names otherwise).
const ACTION_WORDS = {
  sign_in_started: 'starting sign-in',
  'Application Opened': 'the app was just opening',
  'Application Became Active': 'coming back to the app',
  show_detail_viewed: 'opening a show page',
  tab_viewed: 'switching tabs',
  search_performed: 'searching',
  watchlist_add: 'adding to their list',
  watchlist_remove: 'removing from their list',
  ticket_tapped: 'tapping a ticket link',
};
const actionWords = (ev) => ACTION_WORDS[ev] || (ev && ev.startsWith('quiz_step_') ? 'going through the welcome quiz' : `"${ev}"`);

function fmtTime(iso) {
  return new Date(iso).toLocaleString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) + ' ET';
}

/**
 * One email for everything found this run, or null when there is nothing.
 * Subject leads with the most urgent item; ids for idempotency come back too.
 */
function buildAlertEmail({ crashes = [], frozen = [], investigation = null, quiet = null, sentryFresh = [], sentrySpikes = [], sentryUrl = '', reviews = [], rating = null, blind = [] }) {
  const parts = [];
  const subjectBits = [];
  const ids = [];

  if (reviews.length) {
    const r0 = reviews[0];
    subjectBits.push(reviews.length === 1 ? `New App Store review ${stars(r0.rating)} "${r0.title}"` : `${reviews.length} new App Store reviews`);
    ids.push(...reviews.map((r) => r.id));
    parts.push(`<h3 style="margin:16px 0 6px">New App Store review${reviews.length === 1 ? '' : 's'}</h3>${reviews.map((r) => `
<div style="border-left:3px solid #d4a574;padding:6px 10px;margin:8px 0">
<div style="color:#b8860b;font-size:18px">${stars(r.rating)}</div>
<div style="font-weight:bold;margin:4px 0">${esc(r.title)}</div>
<div style="white-space:pre-wrap">${esc(r.body)}</div>
<div style="color:#666;font-size:13px;margin-top:4px">${esc(r.author)}, ${esc(r.country.toUpperCase())} store, version ${esc(r.version || '?')}, ${esc(fmtTime(r.updated))}</div>
</div>`).join('')}`);
  }

  const restartRow = (c) => `<li>${esc(fmtTime(c.ts))}: version ${esc(c.version || '?')} (build ${esc(c.build)}), while ${esc(actionWords(c.prevEvent))}. It reopened ${Math.round(c.gapMs / 1000)}s later.</li>`;
  if (crashes.length) {
    const people = new Set(crashes.map((c) => c.person)).size;
    const versions = [...new Set(crashes.map((c) => c.version || `build ${c.build}`))].join(', ');
    const sure = crashes.every((c) => c.verdict === 'confirmed');
    const word = sure ? 'crashed' : 'probably crashed';
    subjectBits.push(`app ${word} ${crashes.length}x (${people} ${people === 1 ? 'person' : 'people'})`);
    ids.push(...crashes.map((c) => c.id));
    const why = sure
      ? "The crash reporter recorded a crash or a freeze in this version around that time."
      : "Each time the app started over from scratch without the person leaving it first, and the crash reporter couldn't rule out a crash.";
    parts.push(`<h3 style="margin:16px 0 6px">The app ${word} ${crashes.length === 1 ? 'once' : `${crashes.length} times`}</h3>
<p style="margin:0 0 6px">Version ${esc(versions)}. ${why}</p><ul style="margin:0;padding-left:18px">${crashes.map(restartRow).join('')}</ul>`);
  }

  if (frozen.length) {
    subjectBits.push(`app closed and reopened ${frozen.length}x in a day`);
    ids.push(...frozen.map((c) => `hand:${c.id}`));
    parts.push(`<h3 style="margin:16px 0 6px">The app was closed and reopened ${frozen.length} times in a day</h3>
<p style="margin:0 0 6px">The crash reporter recorded no crash, so these were closed by hand. One is normal; this many can mean a screen got stuck.</p><ul style="margin:0;padding-left:18px">${frozen.map(restartRow).join('')}</ul>`);
  }

  if (sentryFresh.length || sentrySpikes.length) {
    const n = sentryFresh.length + sentrySpikes.length;
    subjectBits.push(`${n} app error${n === 1 ? '' : 's'} reported`);
    // Fresh issues by id alone: a retry after a crash mid-run sees a higher count, and must not look like news.
    ids.push(...sentryFresh.map((i) => `s:${i.id}`), ...sentrySpikes.map((i) => `s:${i.id}:${i.count}`));
    const li = (i, extra) => {
      const href = safeUrl(i.permalink);
      const name = href ? `<a href="${esc(href)}">${esc(i.title)}</a>` : esc(i.title);
      return `<li>${name}: ${extra} (${esc(i.userCount || 0)} ${Number(i.userCount) === 1 ? 'person' : 'people'})</li>`;
    };
    parts.push(`<h3 style="margin:16px 0 6px">Error reports from the app</h3><ul style="margin:0;padding-left:18px">${
      sentryFresh.map((i) => li(i, `new, ${esc(i.count)} so far`)).join('')
    }${sentrySpikes.map((i) => li(i, `${esc(i.added)} more since the last email`)).join('')}</ul>${safeUrl(sentryUrl) ? `<p style="margin:6px 0 0"><a href="${esc(sentryUrl)}">All app errors</a></p>` : ''}`);
  }

  if (quiet) {
    subjectBits.push(`no app analytics for ${quiet.quietHours}h`);
    ids.push(`quiet:${quiet.median}`);
    parts.push(`<h3 style="margin:16px 0 6px">The app has gone quiet</h3><p style="margin:0">No analytics at all from real phones in the last ${quiet.quietHours} hours. A normal day last week had about ${quiet.median} events. Either nobody opened the app, or the app stopped sending them.</p>`);
  }

  if (rating) {
    const n = rating.to - rating.from;
    if (!reviews.length) subjectBits.push(n > 0 ? `${n} new App Store star rating${n === 1 ? '' : 's'}` : n < 0 ? 'App Store rating count went down' : 'App Store star ratings changed');
    ids.push(`rating:${rating.to}`);
    parts.push(`<p style="margin:12px 0 0">App Store star ratings: ${esc(rating.from)} → ${esc(rating.to)}${rating.average ? `, average ${esc(Number(rating.average).toFixed(1))} stars` : ''}. Ratings without a written review only show up as this number.</p>`);
  }

  if (blind.length) {
    subjectBits.push('the app watcher is partly blind');
    ids.push(`blind:${blind.join(',')}`);
    parts.push(`<p style="margin:12px 0 0;color:#8a4b00">The watcher has not been able to read ${esc(blind.join(' or '))} for over 6 hours, so problems there could go unnoticed. The failure is also in the daily automation digest.</p>`);
  }

  if (!parts.length) return null;
  if (investigation) {
    parts.push(`<p style="margin:16px 0 0;padding:10px 12px;background:#f2f6f2;border-radius:6px"><b>Nothing for you to do.</b> ${investigation === 'started'
      ? "Claude is starting on this now. You'll get an email with the answer."
      : investigation === 'queued'
        ? "Claude will look into this shortly. You'll get an email with the answer."
        : 'The automatic investigation could not be started this time. The watcher keeps trying.'}</p>`);
  }
  const s = subjectBits.join('; ').replace(/\s+/g, ' ').trim(); // review titles can hold line breaks
  const subject = 'App watch: ' + s.charAt(0).toUpperCase() + s.slice(1);
  const html = `<div style="font-family:-apple-system,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.45;color:#111;max-width:600px">${parts.join('\n')}
<p style="color:#888;font-size:12px;margin-top:20px">Checked every 30 minutes. Crashes come from app analytics and the crash reporter, errors from the app's error reports, reviews from Apple's public review feed (US, UK, Canada, Australia, Ireland, New Zealand).</p></div>`;
  return { subject: subject.length > 160 ? subject.slice(0, 157) + '...' : subject, html, ids };
}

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

/** Ids of the problems alone, so a good review arriving between two tries is not a new problem. */
function problemIds(found) {
  const p = problemsIn(found);
  const mail = buildAlertEmail({ crashes: p.crashes, frozen: p.frozen, quiet: p.quiet, blind: p.blind, sentryFresh: found.sentryFresh, sentrySpikes: found.sentrySpikes, reviews: p.lowReviews });
  return mail ? mail.ids : [];
}

const oneLine = (v) => String(v == null ? '' : v).replace(/[\r\n]+/g, ' ').trim();
/** Words for one alert, used in the card title and the answer email. */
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
    'START-NOW: the owner was just emailed this alert and wants every one looked into immediately, without having to ask (BRO-9837).',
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
    `- The close comment has a line starting \`INBOX-RESOLUTION:\`. That line is emailed to the owner word for word. Write two or three plain sentences: what happened, whether people were affected, what was fixed and when phones get it. No ids, file names or jargon.`,
    '',
    `VERIFY: ${command}`,
  ].join('\n');
  return { title: `From the inbox: iOS app watch: ${what} (${nowIso.slice(0, 16).replace('T', ' ')} UTC)`, description, what };
}

const REWAKE_AFTER_MS = 2.5 * 3600 * 1000;
const LATE_AFTER_MS = 48 * 3600 * 1000;
const MAX_WAKES = 12;
/**
 * What to do about each open investigation.
 * list: [{ id, what, filedAt, wokenAt, wakes, lateTold }]
 * cards: { id: { stateType, resolution } }; a missing card means "could not read", keep it.
 */
function investigationActions(list, cards, nowMs) {
  const out = { answered: [], rewake: [], late: [], open: [] };
  for (const inv of list || []) {
    const card = (cards || {})[inv.id];
    if (card && isTerminalStateType(card.stateType)) { out.answered.push({ ...inv, resolution: card.resolution || (card.stateType === 'duplicate' ? 'This is a repeat of a problem already being worked on.' : '') }); continue; }
    out.open.push(inv);
    if (!card) continue;
    if (card.stateType === 'unstarted' && (inv.wakes || 0) < MAX_WAKES && !(nowMs - Date.parse(inv.wokenAt) < REWAKE_AFTER_MS)) out.rewake.push(inv);
    if (!inv.lateTold && nowMs - Date.parse(inv.filedAt) > LATE_AFTER_MS) out.late.push(inv);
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

/** The email that carries answers back to Tom, or null. */
function buildAnswerEmail({ answered = [], late = [] }) {
  if (!answered.length && !late.length) return null;
  const drill = answered.length > 0 && !late.length && answered.every((a) => a.drill);
  const parts = answered.map((a) => `<h3 style="margin:16px 0 6px">${esc(a.what.charAt(0).toUpperCase() + a.what.slice(1))}</h3>
<p style="margin:0 0 4px">${esc(a.resolution || 'The investigation was closed without a written answer.')}</p>
<p style="margin:0;color:#666;font-size:13px">From the alert on ${esc(fmtTime(a.filedAt))}.</p>`);
  if (late.length) parts.push(`<h3 style="margin:16px 0 6px">Taking longer than it should</h3><p style="margin:0">${late.map((l) => `${esc(l.what)}, from the alert on ${esc(fmtTime(l.filedAt))}`).join('; ')}: no answer after two days. It is still open.</p>`);
  const subject = answered.length
    ? `App watch: what we found (${answered.map((a) => a.what).join('; ')})`
    : 'App watch: an investigation is taking too long';
  return {
    subject: `${drill ? '[Test] ' : ''}${subject.length > 150 ? `${subject.slice(0, 147)}...` : subject}`,
    html: `<div style="font-family:-apple-system,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.45;color:#111;max-width:600px">${parts.join('\n')}</div>`,
    ids: [...answered.map((a) => `answer:${a.id}`), ...late.map((l) => `late:${l.id}`)],
  };
}

module.exports = {
  isPhoneBuild, crashVerdict, attachLastRun, sortJudged, FIRST_REPORTING_BUILD,
  problemsIn, problemIds, hasProblem, problemWords, buildInvestigationCard, investigationActions, resolutionText, buildAnswerEmail,
  NORMAL_BEFORE_OPEN, RESTART_MAX_GAP_MS, CRASH_EMAIL_COOLDOWN_MS, CRASH_BURST, FAIL_RED_AFTER, FAIL_TELL_OWNER_AFTER,
  findCrashRestarts, crashesToSend, quietAlert, sentryChanges,
  parseRssReviews, isFeedShape, newReviews, nextReviewSeen, ratingChange,
  failureStreaks, blindSources, buildAlertEmail, actionWords,
};
