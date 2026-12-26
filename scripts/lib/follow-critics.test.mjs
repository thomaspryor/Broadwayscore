import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { buildFollowCritics, buildRecentReviews, planCriticEvents, CRITIC_MARKER, MAX_PER_CRITIC, MAX_PER_RUN } = require('./follow-critics.js');
const { isFollowKey, isMarkerShow, planFollowEvents } = require('./follow-membership.js');

const NOW = Date.parse('2026-12-24T20:00:00Z');
const feedShows = [
  { id: 'galileo-2026', t: 'Galileo', st: 'open', od: '2026-12-20' },
  { id: 'london-2026', t: 'London Show', st: 'open', od: '2026-12-21', cat: 'west-end' },
  { id: 'soon-2027', t: 'Soon', st: 'previews' },
  { id: 'hadestown-2019', t: 'Hadestown', st: 'open', od: '2019-04-17' },
  { id: 'undated-2020', t: 'Undated', st: 'open' },
];
const build = r => buildRecentReviews({ critics: { 'sara-holdren': { n: 'Sara Holdren', r } }, feedShows, now: NOW });
const STARTED = [`site|${CRITIC_MARKER}`];
const plan = (reviews, existing = STARTED) => planCriticEvents({ existingPairs: existing, reviews, now: NOW });
const news = p => p.rows.filter(r => !r.seeded).map(r => `${r.key} ${r.show_id}`);

test('critic keys are followable, and their marker is not counted as a show', () => {
  assert.ok(isFollowKey('critic:sara-holdren'));
  assert.ok(isMarkerShow(CRITIC_MARKER));
});

test('a review published this week of a new show is news, in every market, with its score', () => {
  const p = plan(build([['galileo-2026', 'Galileo', 78, '2026-12-21', 'vulture'], ['london-2026', 'x', null, '2026-12-22', null], ['soon-2027', 'x', 60, '2026-12-23', null]]));
  assert.deepEqual(news(p), ['critic:sara-holdren galileo-2026', 'critic:sara-holdren london-2026', 'critic:sara-holdren soon-2027']);
  assert.deepEqual(p.rows[0], { key: 'critic:sara-holdren', show_id: 'galileo-2026', label: 'Sara Holdren', show_title: 'Galileo', credit: null, score: 78, seeded: false });
});

test('an old, undated, future-dated or unlisted-show review never reaches the list', () => {
  assert.deepEqual(build([
    ['galileo-2026', 'x', 78, '2026-12-01', null],
    ['galileo-2026', 'x', 78, null, null],
    ['galileo-2026', 'x', 78, '2027-01-20', null],
    ['oh-mary-tour-2026', 'x', 78, '2026-12-22', null],
    [null, 'x', 78, '2026-12-22', null],
  ]), []);
});

test('"new" writing about a long-running show, or one with no opening date, is recorded but never sent', () => {
  const p = plan(build([['hadestown-2019', 'x', 80, '2026-12-22', null], ['undated-2020', 'x', 80, '2026-12-22', null]]));
  assert.equal(p.rows.length, 2);
  assert.deepEqual(news(p), []);
});

test('a review that reached us over a week late is recorded but never sent', () => {
  const p = plan(build([['galileo-2026', 'x', 78, '2026-12-15', null]]));
  assert.equal(p.rows.length, 1);
  assert.deepEqual(news(p), []);
});

test('the first run seeds everything and writes its marker last; a recorded pair never repeats', () => {
  const reviews = build([['galileo-2026', 'x', 78, '2026-12-22', null]]);
  const first = plan(reviews, []);
  assert.ok(first.firstRun);
  assert.deepEqual(news(first), []);
  assert.equal(first.rows.at(-1).show_id, CRITIC_MARKER);
  assert.deepEqual(plan(reviews, first.rows.map(r => `${r.key}|${r.show_id}`)).rows, []);
});

test('an empty list (a failed critic step) records nothing, not even the marker', () => {
  for (const r of [undefined, []]) {
    const p = plan(r, []);
    assert.deepEqual(p.rows, []);
    assert.equal(p.warnings.length, 1);
  }
});

test('bylines that are not one person are left out', () => {
  const critics = Object.fromEntries(['Unknown', 'Staff Writer', 'Editorial Team', 'Guest Critic'].map((n, i) => [`x-${i}`, { n, r: [['galileo-2026', 'x', 1, '2026-12-22', null]] }]));
  assert.deepEqual(buildRecentReviews({ critics, feedShows, now: NOW }), []);
});

test('brakes: one critic or one run gaining far too much goes quiet', () => {
  const row = (c, s) => [c, c, s, s, '2026-12-23', 70, 1];
  const burst = plan([...Array(MAX_PER_CRITIC + 1)].map((_, i) => row('busy', `s${i}`)).concat([row('calm', 's1')]));
  assert.deepEqual(news(burst), ['critic:calm s1']);
  assert.equal(plan([...Array(MAX_PER_RUN + 1)].map((_, i) => row(`c${i}`, 's1'))).alerting, 0);
});

test('critic rows already on file do not disturb the other follows', () => {
  const membership = { shows: {}, labels: {}, members: { site: [] } };
  const p = planFollowEvents({ existingPairs: ['site|__baseline__', `site|${CRITIC_MARKER}`, 'critic:a|x-2026'], membership, now: NOW });
  assert.deepEqual(p.rows, []);
});

test('the Follow page lists active critics under the outlet they write for now', () => {
  const r = (id, d, o) => [id, 'x', 70, d, o];
  const critics = {
    moved: { n: 'Moved On', c: 40, o: [['nytimes', 'The New York Times'], ['wsj', 'WSJ']], r: [r('galileo-2026', '2026-12-20', 'wsj'), r('soon-2027', '2026-12-19', 'wsj'), r('hadestown-2019', '2026-12-18', 'wsj'), r('old', '2012-01-01', 'nytimes')] },
    colleague: { n: 'Zed Colleague', c: 9, o: [['wsj', 'WSJ']], r: [r('galileo-2026', '2026-12-20', 'wsj'), r('soon-2027', '2026-12-19', 'wsj'), r('hadestown-2019', '2026-12-18', 'wsj')] },
    london: { n: 'London Only', c: 9, o: [['guardian', 'The Guardian']], r: [r('london-2026', '2026-12-20', 'guardian')] },
    retired: { n: 'Long Retired', c: 900, o: [['nytimes', 'The New York Times']], r: [r('old', '2020-10-01', 'nytimes')] },
    stray: { n: 'Stray Byline', c: 1, o: [], r: [r('galileo-2026', '2026-12-20', null)] },
  };
  const out = buildFollowCritics({ critics, feedShows, outletTiers: { wsj: 1, guardian: 1, nytimes: 1 }, now: NOW });
  assert.deepEqual(out.all.map(x => x[0]), ['moved', 'colleague', 'london']);
  assert.equal(out.all[0][2], 'WSJ');
  assert.deepEqual(out.suggested, [['moved', 'Moved On', 'WSJ']], 'one per outlet, New York reviewers only');
});

test('a review dated tomorrow is not listed until its day comes', () => {
  const critics = { 'a-b': { n: 'A B', r: [['x-2026', 'X', 80, '2026-12-25', 'o']] } };
  const feedShows = [{ id: 'x-2026', t: 'X', st: 'open', od: '2026-12-20' }];
  assert.equal(buildRecentReviews({ critics, feedShows, now: Date.parse('2026-12-24T20:00:00Z') }).length, 0);
  assert.equal(buildRecentReviews({ critics, feedShows, now: Date.parse('2026-12-25T01:00:00Z') }).length, 1);
});

test('a show still in a long preview run is new; a fractional score is rounded for the integer column', () => {
  const critics = { 'a-b': { n: 'A B', r: [['x-2026', 'X', 78.5, '2026-12-23', 'o']] } };
  const now = Date.parse('2026-12-24T20:00:00Z');
  const row = st => buildRecentReviews({ critics, now, feedShows: [{ id: 'x-2026', t: 'X', st, ps: '2026-10-01' }] })[0];
  assert.deepEqual(row('previews').slice(5), [79, 1]);
  assert.equal(row('open')[6], 0);
});
