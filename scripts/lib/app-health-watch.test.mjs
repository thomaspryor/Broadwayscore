// BRO-9582: iOS app watcher decisions (crash restarts, quiet analytics,
// Sentry app issues, App Store reviews, the alert email).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const L = require('./app-health-watch.js');

let n = 0;
const open = (prevEvent, prevTs, ts, extra = {}) => ({ id: `e${++n}`, person: 'p1', ts, build: '122', version: '1.1.2', prevEvent, prevTs, ...extra });

test('a cold start right after an in-app action is a crash; after backgrounding it is not', () => {
  const rows = [
    // Real Dec 19 case: sign-in started, app reopened 2s later with no backgrounding.
    open('sign_in_started', '2026-12-19T02:55:09.829Z', '2026-12-19T02:55:11.384Z'),
    open('Application Backgrounded', '2026-12-19T01:45:52Z', '2026-12-19T02:30:31Z'),
    open('Application Installed', '2026-12-19T02:52:44.696Z', '2026-12-19T02:52:44.698Z'),
    open('Application Updated', '2026-12-18T14:27:06Z', '2026-12-18T14:27:07Z'),
    open('', '1970-01-01T00:00:00Z', '2026-12-16T04:13:15Z'), // first event ever seen
    open('tab_viewed', '2026-12-10T00:00:00Z', '2026-12-19T00:00:00Z'), // 9 days later: phone died, not a signal
    open('show_detail_viewed', '2026-12-19T01:00:00Z', '2026-12-19T01:00:30Z', { build: '1' }), // simulator
    open('$identify', '2026-12-19T01:00:00Z', '2026-12-19T01:00:01Z'), // SDK bookkeeping, not a user action
  ];
  const got = L.findCrashRestarts(rows);
  assert.equal(got.length, 1);
  assert.equal(got[0].prevEvent, 'sign_in_started');
  assert.equal(Math.round(got[0].gapMs / 1000), 2);
});

test('launches with no build number are not phones and never count as crashes (Dec 19 false alarm)', () => {
  // Real Dec 19 06:26-07:01Z rows: "Desktop" runtime, no $app_build, Opened then Opened 14s later.
  const rows = [null, '', 'null', undefined].map((build) =>
    open('Application Opened', '2026-12-19T06:26:37.644Z', '2026-12-19T06:26:52.482Z', { build }));
  assert.equal(L.findCrashRestarts(rows).length, 0);
  // The same pattern from a real phone build still counts (a crash on launch).
  assert.equal(L.findCrashRestarts([open('Application Opened', '2026-12-19T06:26:37.644Z', '2026-12-19T06:26:52.482Z')]).length, 1);
  assert.equal(L.isPhoneBuild('122'), true);
  assert.equal(L.isPhoneBuild('1'), false);
});

test('crash emails: seen ids never repeat; a 3h cooldown holds small batches', () => {
  const now = Date.parse('2026-12-19T12:00:00Z');
  const c = [{ id: 'x' }, { id: 'y' }];
  assert.deepEqual(L.crashesToSend(c, ['x'], null, now).map((i) => i.id), ['y']);
  assert.deepEqual(L.crashesToSend(c, [], '2026-12-19T10:00:00Z', now), []); // emailed 2h ago, only 2 new
  assert.equal(L.crashesToSend([...c, { id: 'z' }], [], '2026-12-19T10:00:00Z', now).length, 3); // burst of 3 goes now
  assert.equal(L.crashesToSend(c, [], '2026-12-19T08:00:00Z', now).length, 2); // cooldown over
});

test('quiet alert only when analytics normally arrive daily, at most once a day', () => {
  const now = Date.parse('2026-12-19T12:00:00Z');
  const busy = [40, 55, 30, 60, 80, 45, 70];
  assert.ok(L.quietAlert({ recentCount: 0, dailyCounts: busy, quietHours: 24, nowMs: now }));
  assert.equal(L.quietAlert({ recentCount: 3, dailyCounts: busy, quietHours: 24, nowMs: now }), null);
  // Early days like Dec 12-18 (0,20,43,...) with a zero day are still noisy enough to alert? median 43, 6 active days: yes.
  assert.ok(L.quietAlert({ recentCount: 0, dailyCounts: [0, 20, 43, 62, 163, 77, 364], quietHours: 24, nowMs: now }));
  // Sparse usage: no alert.
  assert.equal(L.quietAlert({ recentCount: 0, dailyCounts: [0, 0, 5, 0, 12, 0, 3], quietHours: 24, nowMs: now }), null);
  assert.equal(L.quietAlert({ recentCount: 0, dailyCounts: busy, quietHours: 24, nowMs: now, lastAlertIso: '2026-12-19T01:00:00Z' }), null);
});

test('Sentry: new issues and growth of 5+ since the last email', () => {
  const now = Date.parse('2026-12-19T12:00:00Z');
  const issues = [{ id: 'a', count: 3 }, { id: 'b', count: 20 }, { id: 'c', count: 12 }];
  const ch = L.sentryChanges(issues, { seen: ['b', 'c'], alerted: { b: 10, c: 9 } }, { nowMs: now });
  assert.deepEqual(ch.fresh.map((i) => i.id), ['a']);
  assert.deepEqual(ch.spikes.map((i) => [i.id, i.added]), [['b', 10]]);
  assert.deepEqual(ch.state.alerted, { a: 3, b: 20, c: 9 }); // c keeps its old mark, so slow growth still adds up
  const next = L.sentryChanges([{ id: 'c', count: 14 }], ch.state, { nowMs: now });
  assert.deepEqual(next.spikes.map((i) => i.id), ['c']);
  // The 14-day count falls as old events age out; growth is then measured from the lower number.
  const fell = L.sentryChanges([{ id: 'b', count: 4 }], ch.state, { nowMs: now });
  assert.equal(fell.state.alerted.b, 4);
  assert.deepEqual(L.sentryChanges([{ id: 'b', count: 9 }], fell.state, { nowMs: now }).spikes.map((i) => i.id), ['b']);
});

test('Sentry first run: only issues first seen in the last day count as new', () => {
  const now = Date.parse('2026-12-19T12:00:00Z');
  const ch = L.sentryChanges([
    { id: 'old', count: 50, firstSeen: '2026-12-10T00:00:00Z' },
    { id: 'today', count: 2, firstSeen: '2026-12-19T09:00:00Z' },
  ], null, { nowMs: now });
  assert.deepEqual(ch.fresh.map((i) => i.id), ['today']);
  assert.deepEqual(ch.state.seen.sort(), ['old', 'today']);
});

// Shape of Apple's public review feed (itunes.apple.com/<cc>/rss/customerreviews/.../json).
const feed = {
  feed: {
    entry: [
      { 'im:name': { label: 'Broadway Scorecard' }, id: { label: '6760090370' } }, // app header entry, no rating
      {
        author: { name: { label: 'theaterfan22' } }, 'im:version': { label: '1.1.2' }, 'im:rating': { label: '2' },
        id: { label: '13000000001' }, title: { label: 'Crashes on sign in' }, content: { label: 'Every time I sign in <it> closes.' },
        updated: { label: '2026-12-19T05:00:00-07:00' },
      },
    ],
  },
};

test('review feed parses; the app header entry is skipped; single entry objects work', () => {
  const r = L.parseRssReviews(feed, 'us');
  assert.equal(r.length, 1);
  assert.deepEqual([r[0].id, r[0].rating, r[0].title, r[0].author, r[0].version], ['us:13000000001', 2, 'Crashes on sign in', 'theaterfan22', '1.1.2']);
  assert.equal(L.parseRssReviews({ feed: { entry: feed.feed.entry[1] } }, 'gb')[0].id, 'gb:13000000001');
  assert.deepEqual(L.parseRssReviews({ feed: {} }, 'us'), []); // no reviews yet (today's real feed)
  assert.equal(L.isFeedShape({ feed: {} }), true);
  assert.equal(L.isFeedShape({ error: 'x' }), false); // an error page is a failed read, not "no reviews"
  assert.equal(L.isFeedShape(null), false);
});

test('new reviews: seen ones skipped; first run only counts the last 3 days', () => {
  const r = L.parseRssReviews(feed, 'us');
  const now = Date.parse('2026-12-19T20:00:00Z');
  assert.equal(L.newReviews(r, ['us:13000000001'], { firstRun: false, nowMs: now }).length, 0);
  assert.equal(L.newReviews(r, [], { firstRun: true, nowMs: now }).length, 1);
  assert.equal(L.newReviews(r, [], { firstRun: true, nowMs: now + 10 * 86400e3 }).length, 0);
  // A storefront feed read for the first time (it failed on earlier runs) gets the same 3-day rule.
  assert.equal(L.newReviews(r, [], { newFeeds: ['us'], nowMs: now + 10 * 86400e3 }).length, 0);
  assert.equal(L.newReviews(r, [], { newFeeds: ['gb'], nowMs: now + 10 * 86400e3 }).length, 1);
});

test('seen review ids keep everything still in the feeds', () => {
  const ids = Array.from({ length: 10 }, (_, i) => `us:${i}`);
  const kept = L.nextReviewSeen(ids, ['us:0', 'us:new'], 4);
  assert.ok(kept.includes('us:0') && kept.includes('us:new'));
  assert.equal(kept.length, 4);
  // More feed ids than the cap: keep only the feed ids, not the whole old list.
  assert.deepEqual(L.nextReviewSeen(ids, ['us:a', 'us:b'], 2), ['us:a', 'us:b']);
});

test('star-only ratings show as a count change, per storefront', () => {
  const us0 = { us: { count: 0, average: 0 } };
  assert.deepEqual(L.ratingChange(us0, { us: { count: 1, average: 5 } }), { from: 0, to: 1, average: 5 });
  assert.equal(L.ratingChange({ us: { count: 1, average: 5 } }, { us: { count: 1, average: 5 } }), null);
  assert.equal(L.ratingChange(null, { us: { count: 1, average: 5 } }), null); // no history yet
  // GB failed to answer this time: not a drop.
  assert.equal(L.ratingChange({ us: { count: 1, average: 5 }, gb: { count: 2, average: 4 } }, { us: { count: 1, average: 5 } }), null);
  // +1 in the US and -1 in the UK keeps the total, but it is still a change.
  assert.ok(L.ratingChange({ us: { count: 1, average: 5 }, gb: { count: 2, average: 4 } }, { us: { count: 2, average: 5 }, gb: { count: 1, average: 4 } }));
});

test('source failures: streaks reset on success; Tom hears after 6h, once a day', () => {
  let s = {};
  for (let i = 0; i < 12; i++) s = L.failureStreaks(s, { posthog: true, apple: false });
  assert.deepEqual(s, { posthog: 12, apple: 0 });
  const now = Date.parse('2026-12-19T12:00:00Z');
  assert.deepEqual(L.blindSources(s, null, now).keys, ['posthog']);
  assert.deepEqual(L.blindSources(s, { posthog: '2026-12-19T01:00:00Z' }, now).keys, []);
  // Told about PostHog this morning; Sentry going blind now is still news.
  assert.deepEqual(L.blindSources({ posthog: 12, sentry: 12 }, { posthog: '2026-12-19T01:00:00Z' }, now).keys, ['sentry']);
  assert.deepEqual(L.failureStreaks(s, { posthog: false }).posthog, 0);
  assert.deepEqual(L.blindSources({ posthog: 11 }, null, now).keys, []);
});

test('email: nothing found means no email; review text is escaped and leads the subject', () => {
  assert.equal(L.buildAlertEmail({}), null);
  const reviews = L.parseRssReviews(feed, 'us');
  const crashes = L.findCrashRestarts([open('sign_in_started', '2026-12-19T02:55:09.829Z', '2026-12-19T02:55:11.384Z')]);
  const e = L.buildAlertEmail({ reviews, crashes });
  const nl = L.buildAlertEmail({ reviews: [{ ...reviews[0], title: 'Line one\nLine two' }] });
  assert.doesNotMatch(nl.subject, /\n/); // a line break in a header breaks the send
  assert.match(e.subject, /^App watch: New App Store review ★★☆☆☆ "Crashes on sign in"; app probably crashed 1x \(1 person\)$/);
  assert.match(e.html, /Every time I sign in &lt;it&gt; closes\./);
  assert.doesNotMatch(e.html, /<it>/);
  assert.match(e.html, /while starting sign-in\. It reopened 2s later/);
  assert.doesNotMatch(e.html, /p1/); // no person ids in the email
  assert.deepEqual(e.ids, ['us:13000000001', crashes[0].id]);
});

test('email names quiet analytics and Sentry errors in plain words', () => {
  const e = L.buildAlertEmail({
    quiet: { quietHours: 24, median: 43, activeDays: 6 },
    blind: ['app analytics (crash detection)'],
    sentryFresh: [{ id: 'a', title: 'TypeError: x is undefined', permalink: 'javascript:alert(1)', count: 4, userCount: 2 }],
  });
  assert.match(e.subject, /1 app error reported; no app analytics for 24h; the app watcher is partly blind$/);
  assert.doesNotMatch(e.html, /javascript:/); // only https links
  assert.match(e.html, /A normal day last week had about 43 events/);
  assert.match(e.html, /new, 4 so far \(2 people\)/);
});
