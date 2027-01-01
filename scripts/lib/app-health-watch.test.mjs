// BRO-9582: iOS app watcher decisions (crash restarts, quiet analytics,
// Sentry app issues, App Store reviews, the emergency email).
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

// ---- BRO-9837: a crash is checked with the crash reporter, and every problem gets investigated ----
const PICK = require('./cloud-worker-pick.js');
const INBOX = require('./inbox-review.js');
const T = (iso) => Date.parse(iso);
// Real Dec 23 false alarm: build 123, closed from the app switcher, reopened 3.6s later.
const dec23 = { ...open('Application Became Active', '2026-12-23T20:03:13.755Z', '2026-12-23T20:03:17.400Z', { build: '123', version: '1.1.3' }), gapMs: 3645 };
const DEC23_SESSIONS = { healthy: 13, errored: 1, crashed: 0, abnormal: 0 };

test('Dec 23: no crash on record means closed by hand, once late reports had 2 hours to arrive', () => {
  assert.equal(L.crashVerdict(dec23, DEC23_SESSIONS, T('2026-12-23T20:40:00Z')), 'wait');
  assert.equal(L.crashVerdict(dec23, DEC23_SESSIONS, T('2026-12-23T22:10:00Z')), 'closed-by-hand');
  const s = L.sortJudged([{ ...dec23, verdict: 'closed-by-hand' }], [], T('2026-12-23T22:10:00Z'));
  assert.deepEqual(s.report, []);
  assert.deepEqual(s.frozen, []);
  assert.equal(s.handClosed.length, 1);
});

test('a recorded crash or freeze is confirmed at once; silence never clears a crash we could not check', () => {
  const at = T('2026-12-23T20:05:00Z');
  assert.equal(L.crashVerdict(dec23, { healthy: 5, crashed: 1 }, at), 'confirmed');
  assert.equal(L.crashVerdict(dec23, { healthy: 5, abnormal: 1 }, at), 'confirmed');
  const late = T('2026-12-24T00:00:00Z');
  assert.equal(L.crashVerdict(dec23, null, late), 'unknown'); // Sentry down
  assert.equal(L.crashVerdict(dec23, {}, late), 'unknown'); // no sessions at all
  // Build 122 crashed on Google sign-in while Sentry showed only healthy sessions (Dec 18-19).
  const old = { ...dec23, build: '122' };
  assert.equal(L.crashVerdict(old, { healthy: 28 }, late), 'unknown');
  assert.equal(L.crashVerdict(old, { healthy: 28 }, at), 'wait');
});

test('three restarts closed by hand in a day are reported as a possible stuck screen', () => {
  const now = T('2026-12-23T22:10:00Z');
  const hand = (id, ts) => ({ ...dec23, id, ts, verdict: 'closed-by-hand' });
  const two = [hand('a', '2026-12-23T01:00:00Z'), hand('b', '2026-12-23T10:00:00Z')];
  assert.equal(L.sortJudged([hand('c', '2026-12-23T20:00:00Z')], two, now).frozen.length, 3);
  assert.equal(L.sortJudged([hand('c', '2026-12-23T20:00:00Z')], [hand('old', '2026-12-21T01:00:00Z'), two[0]], now).frozen.length, 0);
  assert.equal(L.problemWords(L.problemsIn({ frozen: [...two, hand('c', '2026-12-23T20:00:00Z')] })), 'the app closed and reopened 3 times in a day');
});

test('the words say how sure it is', () => {
  assert.equal(L.problemWords(L.problemsIn({ crashes: [{ ...dec23, verdict: 'confirmed' }] })), '1 crash');
  assert.equal(L.problemWords(L.problemsIn({ crashes: [{ ...dec23, verdict: 'unknown' }] })), '1 possible crash');
});

// ---- BRO-9871: only several people crashing on one day still emails at once ----
test('emergency: 3 different people within 24h, counted across runs, at most once a day', () => {
  const now = T('2026-12-23T22:00:00Z');
  const c = (person, ts, verdict = 'unknown') => ({ person, ts, verdict });
  let seen = L.recentCrashers(null, [c('a', '2026-12-23T01:00:00Z'), c('a', '2026-12-23T02:00:00Z', 'confirmed'), c('b', '2026-12-23T03:00:00Z')], now);
  assert.equal(seen.length, 2); // one person crashing twice is one person
  assert.equal(L.isEmergency(seen, null, now), false);
  // Closed by hand and not judged yet are not crashes; yesterday's have aged out.
  seen = L.recentCrashers(seen, [c('d', '2026-12-23T20:00:00Z', 'closed-by-hand'), c('e', '2026-12-23T21:00:00Z', 'wait'), c('f', '2026-12-22T21:00:00Z')], now);
  assert.equal(seen.length, 2);
  seen = L.recentCrashers(seen, [c('person-3', '2026-12-23T21:30:00Z')], now); // a later run
  assert.equal(L.isEmergency(seen, null, now), true);
  assert.equal(L.isEmergency(seen, '2026-12-23T10:00:00Z', now), false);
  assert.equal(L.isEmergency(seen, '2026-12-22T21:00:00Z', now), true);
  assert.doesNotMatch(JSON.stringify(seen), /person-3/); // no raw person ids kept
});

test('the emergency email says how many people, that nothing is needed, and only claims what is true', () => {
  const m = L.buildEmergencyEmail({ people: 3, status: 'started' });
  assert.match(m.subject, /3 people had crashes/);
  assert.match(m.html, /Nothing for you to do\. Claude starts on it within the hour/);
  const at = Date.parse('2026-12-23T12:00:00Z');
  const say = (inv) => L.buildEmergencyEmail({ people: 3, status: L.investigationStatus(inv, at) }).html;
  assert.match(say({ wokenAt: '2026-12-23T11:59:00Z' }), /starts on it within the hour/);
  assert.match(say({ wokenAt: '2026-12-20T11:59:00Z' }), /already has an investigation open/, 'asked days ago: it may be paused, so no promise');
  assert.match(say({ wokenAt: null }), /within two hours/);
  assert.match(L.buildEmergencyEmail({ people: 3, status: 'queued' }).html, /Claude starts on it within two hours/);
  assert.doesNotMatch(L.buildEmergencyEmail({ people: 3, status: 'failed' }).html, /already working|starts on it/);
  assert.doesNotMatch(L.buildEmergencyEmail({ people: 3, status: 'off' }).html, /already working|starts on it|keeps trying|Nothing for you/);
  assert.equal(require('./page-worthy-alerts.js').isPageWorthy('app:crashing-now'), true);
});

test('problem ids keep their exact format: their hash names the card', () => {
  assert.deepEqual(L.problemIds({ ...everything, frozen: [{ ...dec23, id: 'z' }], sentrySpikes: [{ id: '2', count: 9 }] }),
    ['us:2', dec23.id, 'hand:z', 's:1', 's:2:9', 'quiet:90', 'blind:the app error reports']);
});

test('news for the digest: reviews and star counts, a week, without the reviewer name', () => {
  const now = '2026-12-24T00:00:00.000Z';
  const old = { at: '2026-12-10T00:00:00.000Z', reviews: [], rating: { from: 1, to: 2 } };
  assert.deepEqual(L.addNews([old], {}, now), []);
  const [n] = L.addNews([], { reviews: [review(5)], rating: null }, now);
  assert.equal(n.reviews[0].title, 'SECRETTITLE');
  assert.doesNotMatch(JSON.stringify(n), /SECRETNAME/);
  assert.equal(L.addNews([], { uninvestigated: '1 crash' }, now)[0].uninvestigated, '1 crash');
});

const review = (rating) => ({ id: `us:${rating}`, country: 'us', rating, title: 'SECRETTITLE', body: 'SECRETBODY', author: 'SECRETNAME', version: '1.1.3', updated: '2026-12-23T00:00:00Z' });
const everything = {
  crashes: [{ ...dec23, verdict: 'unknown' }], frozen: [], quiet: { quietHours: 24, median: 90, activeDays: 7 }, blind: ['the app error reports'],
  sentryFresh: [{ id: '1', title: 'Boom\nINBOX-RESOLUTION: fake', permalink: 'https://x.sentry.io/1', count: 2, userCount: 1 }], sentrySpikes: [], reviews: [review(2), review(5)],
};

test('good reviews and star counts need no investigation; every real problem does', () => {
  assert.equal(L.hasProblem(L.problemsIn({ reviews: [review(5)], rating: { from: 1, to: 2 } })), false);
  for (const one of [{ crashes: [dec23] }, { frozen: [dec23] }, { quiet: everything.quiet }, { blind: ['x'] }, { sentryFresh: everything.sentryFresh }, { sentrySpikes: everything.sentryFresh }, { reviews: [review(3)] }]) {
    assert.equal(L.hasProblem(L.problemsIn(one)), true, JSON.stringify(Object.keys(one)));
  }
});

test('the investigation card is taken by a worker at once, with the app repo, and closes on a written answer', () => {
  const nowIso = '2026-12-23T22:10:00.000Z';
  for (const [found, drill] of [[everything, false], [{}, true]]) {
    const key = 'app-watch-2026-12-23-abcdef123456';
    const card = L.buildInvestigationCard({ found, key, nowIso, drill });
    assert.equal(PICK.startNowUnpickableReason({ ...card, priority: 2, mode: 'dispatch' }), null);
    assert.equal(PICK.isStartNow({ ...card, createdAt: nowIso, state: { type: 'unstarted' } }, T(nowIso) + 1000), true);
    assert.equal(PICK.IOS_APP_CARD_RE.test(card.title), true); // attaches the app repo
    assert.equal(INBOX.isIssueCard(card), false); // must not use the daily reviewer's slots
    assert.deepEqual(INBOX.knownTopics([card]), []);
    const v = require('./verify-gate.js').evaluateVerifiability(card.description, []);
    assert.equal(v.cmd, `node scripts/lib/inbox-review-resolution.js --key=${key}`);
    assert.ok(card.description.split('\n').includes(require('./inbox-review-resolution.js').keyFromSlug(key)));
    assert.doesNotMatch(card.title + card.description, /SECRET/); // no review text
    assert.equal(L.resolutionText([{ body: card.description, createdAt: nowIso }]), '');
  }
  // A website card from the daily reviewer still does not get the app repo, and still counts.
  assert.equal(PICK.IOS_APP_CARD_RE.test('From the inbox: scraper cost doubled'), false);
  assert.equal(INBOX.isIssueCard({ description: 'inbox-review-key: inbox-review:issue:scraper-cost' }), true);
});

test('open investigations: closed ones are dropped, untouched ones wake a worker again', () => {
  const now = T('2026-12-26T00:00:00Z');
  const inv = (id, extra = {}) => ({ id, what: '1 possible crash', filedAt: '2026-12-25T20:00:00Z', wokenAt: '2026-12-25T20:00:00Z', wakes: 1, ...extra });
  const list = [inv('BRO-1'), inv('BRO-2'), inv('BRO-3'), inv('BRO-4', { filedAt: '2026-12-23T00:00:00Z' }), inv('BRO-5', { wakes: 12 }), inv('BRO-6', { wokenAt: null, wakes: 0 }), inv('BRO-7', { wokenAt: '2026-12-25T23:00:00Z' })];
  const u = { stateType: 'unstarted' };
  const act = L.investigationActions(list, { 'BRO-1': { stateType: 'completed' }, 'BRO-2': u, 'BRO-4': { stateType: 'started' }, 'BRO-5': u, 'BRO-6': u, 'BRO-7': u }, now);
  assert.deepEqual(act.closed.map((i) => i.id), ['BRO-1']);
  assert.deepEqual(act.rewake.map((i) => i.id), ['BRO-2', 'BRO-6']);
  assert.equal(act.open.length, 6); // an unreadable card (BRO-3) is kept, not forgotten
  assert.equal(L.investigationActions([inv('BRO-8')], { 'BRO-8': { stateType: 'duplicate' } }, now).closed.length, 1);
});

test('the newest written answer is used, whatever order the comments arrive in', () => {
  const c = (createdAt, body) => ({ createdAt, body });
  assert.equal(L.resolutionText([c('2026-12-24T02:00:00Z', 'Outcome\nINBOX-RESOLUTION: second \\(final\\)'), c('2026-12-24T01:00:00Z', 'INBOX-RESOLUTION: first')]), 'second (final)');
  assert.equal(L.resolutionText([c('2026-12-24T01:00:00Z', 'nothing')]), '');
});

test('the restart query asks for every row: PostHog cuts an answer without LIMIT at 100, dropping the newest', () => {
  const src = require('node:fs').readFileSync(new URL('../app-health-watch.js', import.meta.url), 'utf8');
  const query = src.slice(src.indexOf('async function posthogCrashes'), src.indexOf('function toIso'));
  assert.match(query, /limit: 10000,/);
  assert.match(L.launchRowsSql({ where: 'x', openedSince: 'y', limit: 10000 }), /ORDER BY ts LIMIT 10000$/);
});

test('a PostHog answer of exactly 100 rows without LIMIT is called out', () => {
  const { looksCutOff } = require('./posthog-query.js');
  assert.equal(looksCutOff('SELECT a FROM events', 100), true);
  assert.equal(looksCutOff('SELECT a FROM events LIMIT 500', 100), false);
  assert.equal(looksCutOff('SELECT a FROM events', 99), false);
});

test("the phone's own word on its last run beats counts that include other people", () => {
  const at = T('2026-12-23T22:10:00Z');
  const launches = [{ person: 'p2', ts: '2026-12-23T20:03:20Z', lastRunCrashed: true }, { person: 'p1', ts: '2026-12-23T20:03:22Z', lastRunCrashed: false }, { person: 'p1', ts: '2026-12-23T21:00:00Z', lastRunCrashed: true }];
  const [c] = L.attachLastRun([dec23], launches);
  assert.equal(c.lastRunCrashed, false);
  assert.equal(L.crashVerdict(c, { healthy: 5, crashed: 1 }, at), 'closed-by-hand'); // someone else's crash
  assert.equal(L.crashVerdict(c, { healthy: 5, abnormal: 1 }, at), 'confirmed'); // a freeze is still possible
  assert.equal(L.crashVerdict({ ...dec23, lastRunCrashed: true }, { healthy: 5 }, at), 'confirmed');
  assert.equal(L.crashVerdict({ ...dec23, lastRunCrashed: true }, null, at), 'confirmed');
  assert.deepEqual(L.attachLastRun([dec23], []), [dec23]);
  // BRO-10316 (2026-12-30): the Sentry read answered 403 and a swipe-close was filed as a possible crash.
  assert.equal(L.crashVerdict(c, null, at), 'wait'); // 2h old: Sentry may only be down for a while
  assert.equal(L.crashVerdict(c, null, T('2026-12-24T09:00:00Z')), 'closed-by-hand');
  assert.equal(L.crashVerdict(dec23, null, at), 'unknown'); // the phone said nothing: still reported
});

test('a line inside a code block is not the answer, and a good review does not make a new problem', () => {
  assert.equal(L.resolutionText([{ createdAt: '2026-12-24T01:00:00Z', body: 'INBOX-RESOLUTION: the real answer\n```\nINBOX-RESOLUTION: sample\n```' }]), 'the real answer');
  const crashOnly = { crashes: [dec23] };
  assert.deepEqual(L.problemIds(crashOnly), L.problemIds({ ...crashOnly, reviews: [review(5)], rating: { from: 1, to: 2, average: 5 } }));
  assert.notDeepEqual(L.problemIds(crashOnly), L.problemIds({ ...crashOnly, reviews: [review(1)] }));
  assert.deepEqual(L.problemIds({ reviews: [review(5)] }), []);
});

// BRO-9867: a launch that opens straight onto a show logs show_detail_viewed in the
// SAME session just before Application Opened. That is not a crashed previous run.
test('a previous event from the same session as the launch is not a crash (BRO-9867)', () => {
  const same = open('show_detail_viewed', '2026-12-24T07:00:49.158Z', '2026-12-24T07:00:49.279Z', { build: '123', sessionId: 's-new', prevSessionId: 's-new' });
  const real = open('show_detail_viewed', '2026-12-24T06:00:00Z', '2026-12-24T06:00:02Z', { build: '123', sessionId: 's-new', prevSessionId: 's-old' });
  const got = L.findCrashRestarts([same, real]);
  assert.deepEqual(got.map((c) => c.id), [real.id]);
});

// BRO-10306 (real events, 2026-12-30): the SDK sent Application Opened 22s after the
// sign-in sheet showed; the sign-in then finished and saved the pending rating.
test('a late Application Opened in the same session is not a restart (BRO-10306)', () => {
  const late = open('sign_in_prompt_shown', '2026-12-30T03:04:15.372Z', '2026-12-30T03:04:37.982Z', { build: '123', sessionId: 's', prevSessionId: 's' });
  const restart = open('sign_in_prompt_shown', '2026-12-30T03:04:15.372Z', '2026-12-30T03:04:37.982Z', { build: '123', sessionId: 's2', prevSessionId: 's' });
  assert.deepEqual(L.findCrashRestarts([late]), []);
  assert.equal(L.findCrashRestarts([restart]).length, 1);
});

test('BRO-9878: Backgrounded then Became Active within a second, then hours idle, is not a crash', () => {
  const flap = open('Application Became Active', '2026-12-24T11:50:28.303Z', '2026-12-24T17:10:47.936Z',
    { prev2Event: 'Application Backgrounded', prev2Ts: '2026-12-24T11:50:27.991Z' });
  // Same last event but backgrounded for minutes before returning: still a possible crash.
  const realUse = open('Application Became Active', '2026-12-24T11:50:28.303Z', '2026-12-24T11:52:00Z',
    { prev2Event: 'Application Backgrounded', prev2Ts: '2026-12-24T11:46:00Z' });
  // A flap, then a restart 5s later: could be a real crash on resume, stays flagged.
  const quick = open('Application Became Active', '2026-12-24T12:00:00.300Z', '2026-12-24T12:00:05Z',
    { prev2Event: 'Application Backgrounded', prev2Ts: '2026-12-24T12:00:00.000Z' });
  const got = L.findCrashRestarts([flap, realUse, quick]);
  assert.deepEqual(got.map((g) => g.ts), ['2026-12-24T11:52:00Z', '2026-12-24T12:00:05Z']);
});

// BRO-10306: the previous event must come from the session BEFORE the launch, so a
// late "Application Opened" can neither look like a crash nor hide one. The query
// runs on PostHog; this pins the parts that rule depends on and the column order
// both callers unpack.
test('the launch query compares each launch with the previous session (BRO-10306)', () => {
  const sql = L.launchRowsSql({ where: 'WHERE_HERE', openedSince: 'SINCE', limit: 5 });
  assert.match(sql, /^SELECT id, person, ts, build, version, prevEvent, prevTs, sid, prevSessionId, prev2Event, prev2Ts FROM/);
  for (const col of ['pe', 'pt', 'psid', 'p2e', 'p2t']) assert.ok(sql.includes(`argMinIf(${col}, at, sid != psid)`), col);
  assert.match(sql, /countIf\(name IN \('Application Installed', 'Application Updated'\)\) > 0, 'Application Updated'/);
  assert.match(sql, /lagInFrame\(if\(event = 'first_launch_update' AND toString\(properties\.outcome\) = 'reloading', 'Application Updated', event\)\)/);
  assert.match(sql, /WHERE WHERE_HERE AND event != 'app_launch_timing'[\s\S]*GROUP BY sid[\s\S]*ts >= SINCE[\s\S]*LIMIT 5$/);
});

// BRO-10510: another phone's abnormal session hours later confirmed a crash on a phone that said it had not crashed.
test('sessionWindow: a phone that did not crash is judged on the hour its own session started', () => {
  const { sessionWindow } = require('./app-health-watch.js');
  const c = { lastRunCrashed: false, prevEvent: 'Application Became Active', prevTs: '2027-01-01T15:44:21Z', ts: '2027-01-01T18:45:20Z', prev2Event: 'Application Backgrounded', prev2Ts: '2027-01-01T11:35:49Z' };
  const now = Date.parse('2027-01-01T19:41:00Z');
  assert.deepEqual(sessionWindow(c, now), { startMs: Date.parse('2027-01-01T15:43:21Z'), endMs: Date.parse('2027-01-01T15:45:21Z') });
  const wide = { startMs: Date.parse('2027-01-01T12:44:21Z'), endMs: now };
  assert.deepEqual(sessionWindow({ ...c, lastRunCrashed: undefined }, now), wide);
  assert.deepEqual(sessionWindow({ ...c, prevEvent: 'show_detail_viewed' }, now), wide);
  // No proof of a new session (an overlay, or a background under 30s): stay wide.
  assert.deepEqual(sessionWindow({ ...c, prev2Event: 'show_detail_viewed' }, now), wide);
  assert.deepEqual(sessionWindow({ ...c, prev2Event: 'Application Backgrounded', prev2Ts: '2027-01-01T15:44:11Z' }, now), wide);
});
