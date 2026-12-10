// BRO-8979: "<Problem>: <Show>" titles must class by the PROBLEM, not the show.
// Pure: fixture shows only, no live data. Requires the real module (§15).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const rc = require('./recurrence-classes.js');

const NOW = Date.parse('2026-12-10T12:00:00Z');
const DAY = 864e5;
const iso = (daysAgo) => new Date(NOW - daysAgo * DAY).toISOString();
let n = 50000;
const card = (title, daysAgo, extra = {}) => ({
  identifier: `BRO-${n++}`, title, createdAt: iso(daysAgo), state: { type: 'completed' }, completedAt: iso(daysAgo - 1), description: '', ...extra,
});

const SHOWS = [
  { id: 'much-ado-about-nothing-2026', title: 'Much Ado About Nothing' },
  { id: 'galileo-2026', title: 'Galileo' },
  { id: 'its-a-wonderful-life-2026', title: 'It’s A Wonderful Life: A Live Radio Play' },
  { id: 'rope-off-west-end-2026', title: 'Rope' },
  { id: 'dear-evan-hansen-2016', title: 'Dear Evan Hansen' },
  { id: 'snowman-off-west-end-2026', title: 'The Snowman' },
  { id: 'downstate-2026', title: 'Downstate' },
  { title: '' },
];
const subjects = rc.subjectKeysFromShows(SHOWS);
const classesOf = (cards) => rc.detectClasses(cards, null, { now: NOW, subjects });

test('the Much Ado press night (BRO-7828/7900/7905) is not one class coming back', () => {
  const cards = [
    card('Opening-night reviews stuck ≥60 min: much-ado-about-nothing-2026 (1)', 21),
    card('P1: Opening night miss: Much Ado About Nothing (2026-11-19)', 20),
    card('P2: Opening night miss: Much Ado About Nothing (2026-11-19)', 20),
  ];
  const classes = classesOf(cards);
  assert.ok(!classes.has('much ado about nothing'), 'show name must never be a class key');
  assert.ok(![...classes.values()].some((c) => c.recurring), 'three different problems on one night are not a recurring class');
});

test('the same problem on three different shows is ONE class (slug and name forms)', () => {
  const stuck = classesOf([
    card('Opening-night reviews stuck ≥60 min: galileo-2026 (1)', 20, { state: { type: 'started' } }),
    card('Opening-night reviews stuck ≥60 min: much-ado-about-nothing-2026 (1)', 10),
    card('Opening-night reviews stuck ≥60 min: the-conversation-off-broadway-2026 (1)', 3),
  ]);
  assert.equal(stuck.size, 1);
  const [cls] = stuck.values();
  assert.equal(cls.key, 'opening night reviews stuck min');
  assert.equal(cls.recurring, true);

  const zero = classesOf([
    card('Live show has ZERO critic reviews on site: Dear Evan Hansen', 20),
    card('Live show has ZERO critic reviews on site: The Snowman', 10),
    card('Live show has ZERO critic reviews on site: Downstate', 3),
  ]);
  assert.deepEqual([...zero.keys()], ['live show zero critic reviews site']);
});

test('show names of any length (one word, inner colon) key by the problem', () => {
  for (const t of ['P1: Opening night miss: Rope (2026-11-03)', 'P1: Opening night miss: Galileo (2026-12-06)',
    'P1: Opening night miss: It’s A Wonderful Life: A Live Radio Play (2026-11-23)', 'P2: Opening night miss: Much Ado About Nothing (2026-11-19)']) {
    assert.equal(rc.classKey(t, { subjects }), 'opening night miss', t);
  }
});

test('only a WHOLE-subject suffix is stripped; free text and one-word problems keep the old key', () => {
  const free = 'Live-data test failing: rosie-odonnell-common-knowledge-off-broadway-2026 keeps getting backfilled';
  assert.equal(rc.classKey(free, { subjects }), rc.classKey(free));
  // A suffix that is not a show keeps titleKind's behaviour.
  const t = 'thetimes auth cookies expire in 0.9d: reviews will score on paywall-truncated text';
  assert.equal(rc.classKey(t, { subjects }), 'reviews will score paywall truncated text');
  // One-word problem: too little to class on, old key kept.
  assert.equal(rc.classKey('Downstate: Galileo', { subjects }), rc.classKey('Downstate: Galileo'));
  // No subjects given: the show-id slug rule still applies, names do not.
  assert.equal(rc.classKey('Opening-night reviews stuck ≥60 min: galileo-2026 (1)'), 'opening night reviews stuck min');
  assert.ok(!subjects.has(''));
});

test('per-night grade cards and the missing-show queue are expected repeats, never escalated', () => {
  const miss = classesOf([
    card('P1: Opening night miss: Galileo (2026-12-06)', 4),
    card('P1: Opening night miss: Rope (2026-11-03)', 12),
    card('P2: Opening night miss: Much Ado About Nothing (2026-11-19)', 20),
  ]);
  const [m] = miss.values();
  assert.equal(miss.size, 1);
  assert.ok(m.expected && /missed-at-first-pass/.test(m.expected));
  assert.equal(m.recurring, false);
  for (const t of ['Missing show: Evil Dead: The Musical', 'Missing show: Destiny of Desire']) assert.ok(rc.expectedRepeatReason(t), t);
});

test('workKind finds a subject-keyed card by membership', () => {
  const cards = [
    card('Live show has ZERO critic reviews on site: Dear Evan Hansen', 20),
    card('Live show has ZERO critic reviews on site: The Snowman', 10),
  ];
  const classes = classesOf(cards);
  assert.equal(rc.classOfCard(cards[0], classes).key, 'live show zero critic reviews site');
  assert.equal(rc.workKind(cards[1], classes), 'instance');
});
