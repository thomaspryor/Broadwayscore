// BRO-9318: Tom's trigger list for the weekly show updates email, and the
// guards that keep it honest (count drift, audience grade flicker, big swings).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const { makeTmpDir } = require(path.join(REPO, 'scripts/lib/tmpdir-for-tests.js'));
const U = require(path.join(REPO, 'scripts/lib/show-updates.js'));
const { buildShowUpdatesEmail } = require(path.join(REPO, 'scripts/lib/show-updates-email.js'));

const NOW = new Date('2026-12-17T14:00:00Z');
const base = {
  status: 'open', reviewCount: 2, reviewKeys: ['a', 'b'], criticRounded: 72,
  audienceGrade: 'B+', audienceScore: 80, audienceReviews: 100, awards: {}, closingDate: null,
};
const types = (r) => r.changes.map(c => c.type);
const found = (...names) => () => { const l = names.map(k => ({ outlet: `Outlet ${k}`, publishDate: '2026-12-15' })); return { fresh: l, recent: l }; };
const none = found();

test('nothing changed: no news', () => {
  assert.deepEqual(types(U.diffShowUpdates(base, { ...base }, { now: NOW, newReviews: none })), []);
});

test('one new review is news and names the outlet', () => {
  const r = U.diffShowUpdates(base, { ...base, reviewCount: 3, reviewKeys: ['a', 'b', 'c'] }, { now: NOW, newReviews: found('c') });
  assert.deepEqual(types(r), ['new-reviews']);
  assert.equal(r.changes[0].message, '1 new critic review: Outlet c');
});

test('review count drifting up with no new review key is not news', () => {
  const r = U.diffShowUpdates(base, { ...base, reviewCount: 3 }, { now: NOW, newReviews: none });
  assert.deepEqual(types(r), []);
});

// BRO-10354. The Dec 30 2026 email called 160 reviews new; 57 were already on
// the page and had only had a critic name filled in, 12 had no date (one was from 2012).
const PREV_AT = '2026-12-24T19:53:34Z';
const SENT = new Date('2026-12-30T15:23:49Z');
const review = (o) => ({ showId: 's', outletId: 'frontmezzjunkies', outlet: 'Front Mezz Junkies', criticName: null, url: 'https://frontmezzjunkies.com/downstate/', publishDate: '2026-12-22', ...o });
const fresh = (before, after) => U.newlyPublishedReviews(after, U.reviewIdentity(before), { prevAt: PREV_AT, now: SENT });

test('a review already on the page is not new when its critic name is filled in', () => {
  const r = fresh([review()], [review({ criticName: 'Steven Ross', url: 'http://www.frontmezzjunkies.com/downstate?utm_source=x' })]);
  assert.deepEqual(r, { fresh: [], recent: [] });
});

test('a review already on the page is not new when its link is corrected', () => {
  const r = fresh([review({ criticName: 'Steven Ross' })], [review({ criticName: 'Steven Ross', url: 'https://frontmezzjunkies.com/other/' })]);
  assert.deepEqual(r, { fresh: [], recent: [] });
});

test('new means published since the last email, or up to a week before it', () => {
  const on = (publishDate) => fresh([], [review({ publishDate })]);
  assert.equal(on('2026-12-28').fresh.length, 1);
  assert.equal(on('2026-12-17').fresh.length, 1, 'reached us a few days late');
  assert.equal(on('2026-12-16').fresh.length, 0);
  assert.equal(on('2026-12-16').recent.length, 1, 'still explains a score move');
  assert.equal(on('2026-11-01').recent.length, 0);
  assert.equal(on(null).recent.length, 0, 'no date: cannot be called new');
});

test('a last state with no review links stored reports no reviews', () => {
  const { reviewKeys } = U.reviewIdentity([]);
  assert.deepEqual(U.newlyPublishedReviews([review()], { reviewKeys }, { prevAt: PREV_AT, now: SENT }), { fresh: [], recent: [] });
  assert.deepEqual(U.newlyPublishedReviews([review()], { reviewUrls: [] }, { prevAt: PREV_AT, now: SENT }), { fresh: [], recent: [] });
});

test('links that differ only in a real query value are different reviews', () => {
  const l = id => U.reviewUrlKey({ url: `https://www.lightingandsoundamerica.com/news/story.asp?ID=${id}` });
  assert.notEqual(l('-52HWO2'), l('-6YK0P3'));
  assert.equal(U.reviewUrlKey({ url: null }), null);
});

test('detect-show-changes: stored state carries links, and a filled-in critic name is no news', () => {
  const { buildCurrentState, detectChanges } = require(path.join(REPO, 'scripts/detect-show-changes.js'));
  const shows = { shows: [{ id: 's', status: 'open' }] };
  const state = reviews => buildCurrentState(shows, { reviews }, null, null, null, null);
  const before = [review()];
  const run = (after) => detectChanges(state(after), state(before), { reviews: { reviews: after }, now: SENT, prevAt: PREV_AT }).s || [];
  assert.deepEqual(run([review({ criticName: 'Steven Ross' })]), []);
  const extra = review({ outletId: 'blogcritics', outlet: 'Blogcritics', url: 'https://blogcritics.org/x' });
  assert.deepEqual(run([review({ criticName: 'Steven Ross' }), extra]).map(c => c.message), ['1 new critic review: Blogcritics']);
});

test('of two unseen reviews by one critic the newer counts, and a future date does not', () => {
  const r = fresh([], [review({ publishDate: '2026-11-25', url: 'https://a.com/1' }), review({ publishDate: '2026-12-29', url: 'https://a.com/2' })]);
  assert.deepEqual(r.fresh.map(x => x.publishDate), ['2026-12-29']);
  assert.equal(fresh([], [review({ publishDate: '2027-03-01' })]).recent.length, 0);
});

const SENT_AT = '2026-12-30T15:24:28Z';
const THURSDAY = new Date('2026-12-31T14:00:00Z');
test('one email a week: the day after a send, a run waits; next Thursday it runs', () => {
  assert.equal(U.sendGate({ lastSentAt: SENT_AT }, null, THURSDAY), 'wait');
  assert.equal(U.sendGate({ lastSentAt: SENT_AT }, null, new Date('2027-01-07T14:00:00Z')), 'run');
  assert.equal(U.sendGate({ lastSentAt: '2026-12-24T19:54:05Z' }, null, THURSDAY), 'run', 'a late send does not eat the next Thursday');
  assert.equal(U.sendGate({}, null, THURSDAY), 'run');
});

test('a send that stopped part-way is finished, not started over', () => {
  const checkpoint = { sent: ['x'], timestamp: SENT_AT };
  assert.equal(U.sendGate({ lastSentAt: SENT_AT }, checkpoint, THURSDAY), 'retry');
  assert.equal(U.sendGate({}, checkpoint, THURSDAY), 'retry', 'the run died before saving the digest');
  assert.equal(U.sendGate({}, checkpoint, new Date('2027-01-07T14:00:00Z')), 'run');
});

test('any email that went out starts the week, and undelivered news stays', () => {
  const digest = { changes: { a: [1], b: [1], c: [1] } };
  const r = U.recordSend(digest, { readersPerShow: { a: 1, b: 2 }, sentPerShow: { a: 1, b: 1 }, alreadyHad: ['c'], sentCount: 1, now: new Date(SENT_AT) });
  assert.deepEqual([r.delivered, r.allDelivered, Object.keys(digest.changes)], [['a', 'c'], false, ['b']]);
  assert.equal(Date.parse(digest.lastSentAt), Date.parse(SENT_AT));
  const quiet = { changes: {} };
  U.recordSend(quiet, { readersPerShow: {}, sentPerShow: {}, sentCount: 0 });
  assert.equal(quiet.lastSentAt, undefined);
});

test('both scripts do nothing the day after a send', (t) => {
  const dir = makeTmpDir(t, 'show-updates-');
  const file = path.join(dir, 'show-changes-digest.json');
  const digest = JSON.stringify({ generatedAt: new Date().toISOString(), lastSentAt: new Date(Date.now() - 86400000).toISOString(), currentState: {}, changes: { s: [{ type: 'new-reviews', message: 'x' }] } });
  fs.writeFileSync(file, digest);
  const run = (script) => {
    // No Supabase keys: past the guard, the sender would stop with an error, never send.
    const env = { PATH: process.env.PATH, HOME: process.env.HOME, SHOW_UPDATES_AUDIT_DIR: dir, RESEND_API_KEY: 'unused', GITHUB_ACTIONS: 'true' };
    const r = spawnSync(process.execPath, [path.join(REPO, 'scripts', script)], { env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /one a week/);
    assert.equal(fs.readFileSync(file, 'utf8'), digest);
  };
  run('detect-show-changes.js');
  run('send-follow-notifications.js');
});

test('a merged score line keeps the review behind it', () => {
  const line = (from, to, recentReview) => ({ type: 'score-change', from, to, recentReview, message: 'x' });
  assert.equal(U.mergeSameType(line(70, 72, true), line(72, 74, false)).recentReview, true);
  assert.equal(U.mergeSameType(line(70, 72, false), line(72, 74, false)).recentReview, false);
});

test('a score move with only an older, late-found review behind it still goes out', () => {
  const r = U.diffShowUpdates(base, { ...base, criticRounded: 73 }, { now: NOW, newReviews: () => ({ fresh: [], recent: [review()] }) });
  assert.deepEqual(U.readerNews(r.changes).map(c => c.type), ['score-change']);
  const cleanup = U.diffShowUpdates(base, { ...base, criticRounded: 73 }, { now: NOW, newReviews: none });
  assert.deepEqual(U.readerNews(cleanup.changes), []);
});

test('critic score: whole number change only', () => {
  assert.deepEqual(types(U.diffShowUpdates(base, { ...base, criticRounded: 72 }, { now: NOW })), []);
  const r = U.diffShowUpdates(base, { ...base, criticRounded: 73 }, { now: NOW });
  assert.equal(r.changes[0].message, 'Critic score up from 72 to 73');
});

test('audience grade: change past the boundary by a point is news', () => {
  const r = U.diffShowUpdates(base, { ...base, audienceGrade: 'A-', audienceScore: 84.2, audienceReviews: 110 }, { now: NOW });
  assert.deepEqual(types(r), ['audience-grade']);
  assert.equal(r.changes[0].message, 'Audience grade went from B+ to A-');
  assert.equal(r.audience.audienceGrade, 'A-');
});

test('audience grade: flicker within a point of the boundary is held', () => {
  const r = U.diffShowUpdates(base, { ...base, audienceGrade: 'A-', audienceScore: 83.4, audienceReviews: 110 }, { now: NOW });
  assert.deepEqual(types(r), []);
  assert.equal(r.audience.audienceGrade, 'B+', 'baseline keeps the grade readers were told');
});

test('audience grade: a swing over 15 points waits a run, then reports', () => {
  const cur = { ...base, audienceGrade: 'A+', audienceScore: 97, audienceReviews: 140 };
  const first = U.diffShowUpdates(base, cur, { now: NOW });
  assert.deepEqual(types(first), []);
  assert.equal(first.audience.audiencePending.grade, 'A+');
  const second = U.diffShowUpdates({ ...base, ...first.audience }, cur, { now: NOW });
  assert.deepEqual(types(second), ['audience-grade']);
});

test('audience grade: fewer audience reviews than before is data churn', () => {
  const r = U.diffShowUpdates(base, { ...base, audienceGrade: 'A-', audienceScore: 85, audienceReviews: 90 }, { now: NOW });
  assert.deepEqual(types(r), []);
});

test('audience grade: pre-BRO-9318 baseline adopts today without news', () => {
  const { audienceGrade, ...old } = base;
  const r = U.diffShowUpdates(old, { ...base, audienceGrade: 'A' }, { now: NOW });
  assert.deepEqual(types(r), []);
  assert.equal(r.audience.audienceGrade, 'A');
});

test('previews start and final two weeks (once per closing date)', () => {
  const r = U.diffShowUpdates({ ...base, status: 'upcoming' }, { ...base, status: 'previews' }, { now: NOW });
  assert.deepEqual(types(r), ['previews-start']);
  const cur = { ...base, closingDate: '2026-12-28' };
  const fw = U.diffShowUpdates(base, cur, { now: NOW });
  assert.deepEqual(types(fw), ['final-weeks']);
  const again = U.diffShowUpdates({ ...cur, finalWeeksFor: fw.finalWeeksFor }, cur, { now: NOW });
  assert.deepEqual(types(again), []);
  assert.deepEqual(types(U.diffShowUpdates(base, { ...base, closingDate: '2027-01-20' }, { now: NOW })), []);
});

test('award nominations and wins', () => {
  const prev = { ...base, awards: { tony: { n: 0, w: 0 } } };
  const nom = U.diffShowUpdates(prev, { ...base, awards: { tony: { n: 6, w: 0, y: 2027 } } }, { now: NOW });
  assert.equal(nom.changes[0].message, 'Nominated for 6 Tony Awards');
  const win = U.diffShowUpdates({ ...base, awards: { tony: { n: 6, w: 0, y: 2027 } } }, { ...base, awards: { tony: { n: 6, w: 1, y: 2027 } } }, { now: NOW });
  assert.equal(win.changes[0].message, 'Won 1 Tony Award');
});

test('pending news folds into one line per kind', () => {
  const a = { type: 'score-change', from: 70, to: 72, message: 'x' };
  assert.equal(U.mergeSameType(a, { type: 'score-change', from: 72, to: 74 }).message, 'Critic score up from 70 to 74');
  assert.equal(U.mergeSameType(a, { type: 'score-change', from: 72, to: 70 }), null, 'back where it was');
  const r = U.mergeSameType({ type: 'new-reviews', count: 1, outlets: ['A'] }, { type: 'new-reviews', count: 2, outlets: ['B', 'C'] });
  assert.equal(r.message, '3 new critic reviews: A, B and C');
});

test('readers: follow and Want to See merge per email, case-insensitive', () => {
  const m = U.groupShowsByReader({ s1: ['Ann@x.com'] }, [{ email: 'ann@x.com', showId: 's1' }, { email: 'ann@x.com', showId: 's2' }]);
  assert.equal(m.size, 1);
  assert.deepEqual([...m.get('ann@x.com').shows], [['s1', 'both'], ['s2', 'saved']]);
});

test('email: whole-number badge, poster, no decimals anywhere', () => {
  const show = { id: 'x-2026', slug: 'x-2026', title: 'X', category: 'broadway', venue: 'Hall', status: 'open', images: { poster: '/images/shows/x/poster.webp' } };
  const { html, subject } = buildShowUpdatesEmail([{ show, source: 'saved', score: 72.46, audienceGrade: 'A-', changes: [{ type: 'score-change', message: 'Critic score up from 71 to 72' }] }], {});
  assert.match(html, /score=72&/);
  assert.match(html, /poster\.webp/);
  assert.doesNotMatch(html, /72\.4/);
  assert.equal(subject, 'New critic score for X');
});

test('detectChanges keeps the accepted grade, today\'s grade and final-weeks marker on the saved state', () => {
  const { detectChanges } = require(path.join(REPO, 'scripts/detect-show-changes.js'));
  const prev = { s: { ...base, status: 'open', closingDate: '2026-12-28' } };
  const cur = { s: { ...base, audienceGrade: 'A-', audienceScore: 83.4, audienceReviews: 120, closingDate: '2026-12-28' } };
  const changes = detectChanges(cur, prev, { now: NOW, showsMap: { s: { id: 's' } } });
  assert.deepEqual(changes.s.map(c => c.type), ['final-weeks'], 'flicker held, final weeks reported');
  assert.equal(cur.s.audienceGrade, 'B+', 'saved baseline keeps the grade readers were told');
  assert.equal(cur.s.audienceGradeNow, 'A-', 'the card shows what the site shows today');
  assert.equal(cur.s.finalWeeksFor, '2026-12-28');
  const again = detectChanges({ s: { ...cur.s } }, { s: cur.s }, { now: NOW, showsMap: { s: { id: 's' } } });
  assert.equal(again.s, undefined, 'final weeks sent once per closing date');
});

test('a new closing date inside two weeks reads as one closing line, not two', () => {
  const { detectChanges } = require(path.join(REPO, 'scripts/detect-show-changes.js'));
  const cur = { s: { ...base, closingDate: '2026-12-28' } };
  const changes = detectChanges(cur, { s: { ...base } }, { now: NOW, showsMap: { s: { id: 's' } } });
  assert.deepEqual(changes.s.map(c => c.type), ['closing-announced']);
  assert.equal(cur.s.finalWeeksFor, '2026-12-28', 'no separate reminder later either');
});

test('a pending score line from the old detector (no whole-number from) is replaced, not merged into "from undefined"', () => {
  const legacy = { type: 'score-change', message: 'Score up 82.4 to 86.7', newScore: 86.7 };
  const fresh = { type: 'score-change', from: 85, to: 87, message: 'Critic score up from 85 to 87' };
  const m = U.mergeSameType(legacy, fresh);
  assert.equal(m.message, 'Critic score up from 85 to 87');
  assert.ok(!/undefined/.test(m.message));
  const r = U.mergeSameType({ type: 'new-reviews', message: 'old' }, { type: 'new-reviews', count: 2, outlets: ['A', 'B'] });
  assert.equal(r.count, 2);
});

test('critic score is rounded once: 82.45 shows as 82 in the badge and subject', () => {
  const { criticBadge } = require(path.join(REPO, 'scripts/lib/show-updates-email.js'));
  assert.match(criticBadge(82.45, 'musical'), /82/);
  assert.doesNotMatch(criticBadge(82.45, 'musical'), />83</);
});

test('a critic score move with no fresh review is left out (housekeeping, not news)', () => {
  const housekeeping = [{ type: 'score-change', from: 85, to: 86, message: 'Critic score up from 85 to 86' }];
  assert.deepEqual(U.readerNews(housekeeping), []);
  const withReview = [{ type: 'new-reviews', count: 2, message: '2 new critic reviews' }, { type: 'score-change', from: 85, to: 86, message: 'x' }];
  assert.equal(U.readerNews(withReview).length, 2);
  const otherNews = [{ type: 'final-weeks', message: 'Last two weeks' }, { type: 'score-change', from: 85, to: 86, message: 'x' }];
  assert.deepEqual(U.readerNews(otherNews).map(c => c.type), ['final-weeks']);
});

test('every show updates send carries the Show updates topic and a one-click link for that topic', () => {
  const prev = process.env.EMAIL_PREFS_SECRET;
  process.env.EMAIL_PREFS_SECRET = 'test-key-for-show-updates';
  try {
    const { prefsHelpers } = require(path.join(REPO, 'scripts/send-follow-notifications.js'));
    const p = prefsHelpers();
    assert.equal(p.topicId, '9b6b0f2b-b73a-463c-bf7b-b881517e0f31');
    const one = new URL(p.oneClickUrl('reader@example.com'));
    assert.equal(one.pathname, '/api/email-prefs/one-click');
    assert.equal(one.searchParams.get('topic'), 'show_updates');
    assert.ok(one.searchParams.get('t'), 'signed');
    assert.match(p.settingsUrl('reader@example.com'), /\/email-settings\?/);
  } finally {
    if (prev === undefined) delete process.env.EMAIL_PREFS_SECRET; else process.env.EMAIL_PREFS_SECRET = prev;
  }
});

// BRO-9894 (Tom, Dec 25 2026): every show in the email carries its closing date when it has one.
test('email: each card shows the closing date, once, in the site\'s words', () => {
  const { closingLine } = require(path.join(REPO, 'scripts/lib/show-updates-email.js'));
  const now = new Date('2026-12-24T14:00:00Z');
  const review = [{ type: 'new-reviews', count: 1, message: '1 new critic review: X' }];
  const show = (extra) => ({ id: 'x-2026', slug: 'x-2026', title: 'X', category: 'broadway', venue: 'Hall', status: 'open', images: {}, ...extra });
  const build = (s, changes = review) => buildShowUpdatesEmail([{ show: s, source: 'saved', score: 72, audienceGrade: 'A', changes }], { now });

  const closes = build(show({ closingDate: '2027-01-31' }));
  assert.match(closes.html, />Closes Jan&nbsp;31,&nbsp;2027</);
  assert.match(closes.text, /^Closes Jan 31, 2027$/m);

  const to = (d) => [{ announcedAt: null, from: '2027-01-01', to: d }];
  assert.equal(closingLine(show({ closingDate: '2027-01-31', closingExtensions: to('2027-01-31') }), review, now), 'Extended through Jan 31, 2027');
  assert.equal(closingLine(show({ closingDate: '2027-01-10', closingExtensions: to('2027-02-14') }), review, now), 'Closes Jan 10, 2027', 'extension cut short (Downstate)');
  assert.equal(closingLine(show({ closingDate: '2026-12-24' }), review, now), 'Closes Dec 24, 2026', 'closing today is not closed yet');
  assert.equal(closingLine(show({ status: 'closed', closingDate: '2026-12-20' }), review, now), 'Closed Dec 20, 2026');

  const lateNight = new Date('2026-12-21T01:00:00Z'); // Dec 21 in London, still Dec 20 in New York
  assert.equal(closingLine(show({ category: 'west-end', closingDate: '2026-12-20' }), review, lateNight), 'Closed Dec 20, 2026');
  assert.equal(closingLine(show({ closingDate: '2026-12-20' }), review, lateNight), 'Closes Dec 20, 2026');

  for (const none of [{}, { closingDate: null }, { closingDate: 'TBA' }, { closingDate: '2027-02-30' }]) {
    const e = build(show(none));
    assert.doesNotMatch(e.html + e.text, /Closes|Closed|Extended through|Invalid|undefined/);
  }

  const final = [{ type: 'final-weeks', closingDate: '2027-01-03', message: 'Final two weeks: last performance January 3' }];
  assert.doesNotMatch(build(show({ closingDate: '2027-01-03' }), final).html, />Closes /, 'the news line already gives this date');
  assert.match(build(show({ closingDate: '2027-02-03' }), final).html, />Closes Feb&nbsp;3,&nbsp;2027</, 'date moved since the news was found');
});
