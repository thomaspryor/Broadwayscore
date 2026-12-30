// BRO-9318: Tom's trigger list for the weekly show updates email, and the
// guards that keep it honest (count drift, audience grade flicker, big swings).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const U = require(path.join(REPO, 'scripts/lib/show-updates.js'));
const { buildShowUpdatesEmail } = require(path.join(REPO, 'scripts/lib/show-updates-email.js'));

const NOW = new Date('2026-12-17T14:00:00Z');
const base = {
  status: 'open', reviewCount: 2, reviewKeys: ['a', 'b'], criticRounded: 72,
  audienceGrade: 'B+', audienceScore: 80, audienceReviews: 100, awards: {}, closingDate: null,
};
const types = (r) => r.changes.map(c => c.type);
const rows = (keys) => keys.map(k => ({ outlet: `Outlet ${k}`, publishDate: '2026-12-15' }));

test('nothing changed: no news', () => {
  assert.deepEqual(types(U.diffShowUpdates(base, { ...base }, { now: NOW, newReviews: rows })), []);
});

test('one new review is news and names the outlet', () => {
  const r = U.diffShowUpdates(base, { ...base, reviewCount: 3, reviewKeys: ['a', 'b', 'c'] }, { now: NOW, newReviews: rows });
  assert.deepEqual(types(r), ['new-reviews']);
  assert.equal(r.changes[0].message, '1 new critic review: Outlet c');
});

test('review count drifting up with no new review key is not news', () => {
  const r = U.diffShowUpdates(base, { ...base, reviewCount: 3 }, { now: NOW, newReviews: rows });
  assert.deepEqual(types(r), []);
});

test('an old review re-added (finder filters it out) is not news', () => {
  const r = U.diffShowUpdates(base, { ...base, reviewKeys: ['a', 'b', 'old'] }, { now: NOW, newReviews: () => [] });
  assert.deepEqual(types(r), []);
});

test('first run with no stored review keys reports no reviews', () => {
  const { reviewKeys, ...noKeys } = base;
  const r = U.diffShowUpdates(noKeys, { ...base, reviewKeys: ['a', 'b', 'c'] }, { now: NOW, newReviews: rows });
  assert.deepEqual(types(r), []);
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
