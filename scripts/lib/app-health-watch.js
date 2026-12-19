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
 * This is a bridge: once Sentry crash reports arrive from phones (app commit
 * e01348c, shipped by OTA), Sentry is the primary crash source. Remove this
 * signal if the app ever reloads its JS runtime on purpose.
 */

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
    const gap = Date.parse(r.ts) - Date.parse(r.prevTs);
    if (!Number.isFinite(gap) || gap < 0 || gap > RESTART_MAX_GAP_MS) continue;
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
function buildAlertEmail({ crashes = [], quiet = null, sentryFresh = [], sentrySpikes = [], sentryUrl = '', reviews = [], rating = null, blind = [] }) {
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

  if (crashes.length) {
    const people = new Set(crashes.map((c) => c.person)).size;
    const versions = [...new Set(crashes.map((c) => c.version || `build ${c.build}`))].join(', ');
    subjectBits.push(`app probably crashed ${crashes.length}x (${people} ${people === 1 ? 'person' : 'people'})`);
    ids.push(...crashes.map((c) => c.id));
    const rows = crashes.map((c) => `<li>${esc(fmtTime(c.ts))}: version ${esc(c.version || '?')} (build ${esc(c.build)}), while ${esc(actionWords(c.prevEvent))}. It reopened ${Math.round(c.gapMs / 1000)}s later.</li>`).join('');
    parts.push(`<h3 style="margin:16px 0 6px">The app probably crashed ${crashes.length === 1 ? 'once' : `${crashes.length} times`}</h3>
<p style="margin:0 0 6px">Version ${esc(versions)}. Each time the app started over from scratch without the person leaving it first. On an iPhone that almost always means it crashed or froze and was shut down.</p><ul style="margin:0;padding-left:18px">${rows}</ul>`);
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
    parts.push(`<h3 style="margin:16px 0 6px">The app has gone quiet</h3><p style="margin:0">No analytics at all from real phones in the last ${quiet.quietHours} hours. A normal day last week had about ${quiet.median} events. Either nobody opened the app, or the app stopped sending them. Opening the app on your phone once tells you which: if it works, this was just a slow day.</p>`);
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
  const s = subjectBits.join('; ').replace(/\s+/g, ' ').trim(); // review titles can hold line breaks
  const subject = 'App watch: ' + s.charAt(0).toUpperCase() + s.slice(1);
  const html = `<div style="font-family:-apple-system,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.45;color:#111;max-width:600px">${parts.join('\n')}
<p style="color:#888;font-size:12px;margin-top:20px">Checked every 30 minutes. Crashes come from app analytics, errors from the app's error reports, reviews from Apple's public review feed (US, UK, Canada, Australia, Ireland, New Zealand).</p></div>`;
  return { subject: subject.length > 160 ? subject.slice(0, 157) + '...' : subject, html, ids };
}

module.exports = {
  isPhoneBuild,
  NORMAL_BEFORE_OPEN, RESTART_MAX_GAP_MS, CRASH_EMAIL_COOLDOWN_MS, CRASH_BURST, FAIL_RED_AFTER, FAIL_TELL_OWNER_AFTER,
  findCrashRestarts, crashesToSend, quietAlert, sentryChanges,
  parseRssReviews, isFeedShape, newReviews, nextReviewSeen, ratingChange,
  failureStreaks, blindSources, buildAlertEmail, actionWords,
};
