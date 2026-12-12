// BRO-8979: "<Problem>: <Show>" titles must class by the PROBLEM, not the show.
// Pure: fixture shows only, no live data. Requires the real module (§15).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const rc = require('./recurrence-classes.js');
// The detector reads shows.json for subjects: point it at the fixture, never live data (BRO-8107).
process.on('exit', require('./shows-json-fixture.js').useShowsFixture([{ id: 'galileo-2026', title: 'Galileo' }]));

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

// ---- ship-check follow-ups ----
const det = require('../recurrence-detector.js');

test('email-only press-night grade cards keep their own escalatable class', () => {
  const grade = (title, kinds, daysAgo) => card(title, daysAgo, { description: `x\npress-night-card-key: s\n${kinds.map((k) => `press-night-miss: ${k}`).join('\n')}` });
  const classes = classesOf([
    grade('P2: Opening night miss: Rope (2026-11-03)', ['email-reddit-stale'], 25),
    grade('P2: Opening night miss: Galileo (2026-12-06)', ['email-broadcast-missing'], 15),
    grade('P2: Opening night miss: Much Ado About Nothing (2026-11-19)', ['email-reddit-stale'], 5),
    grade('P1: Opening night miss: Downstate (2026-11-15)', ['review-cititour', 'email-reddit-missing'], 10),
  ]);
  const email = classes.get(rc.EMAIL_GRADE_KEY);
  assert.ok(email && email.recurring && !email.expected, 'three draft misses are a recurring class');
  assert.equal(email.instances.length, 3);
  const review = classes.get('opening night miss');
  assert.ok(review.expected, 'a card with a review miss stays with the per-outlet-tracked family');
  assert.equal(rc.expectedRepeatReason('P2: Opening night miss: Rope (2026-11-03)', 'press-night-miss: email-reddit-stale'), null);
  assert.ok(rc.expectedRepeatReason('P2: Missing show: Rope'));
});

test('a root card whose key retired answers through the recurring classes its cards moved to', () => {
  const muchAdo = [
    card('Opening-night reviews stuck ≥60 min: much-ado-about-nothing-2026 (1)', 21, { state: { type: 'canceled' }, completedAt: null, canceledAt: iso(20) }),
    card('P2: Opening night miss: Much Ado About Nothing (2026-11-19)', 20, { description: 'press-night-miss: email-reddit-stale' }),
  ];
  const others = [
    card('P2: Opening night miss: Rope (2026-11-03)', 12, { description: 'press-night-miss: email-broadcast-stale' }),
    card('P2: Opening night miss: Galileo (2026-12-06)', 4, { description: 'press-night-miss: email-reddit-missing' }),
  ];
  const root = card('Root cause: "Opening night miss: Much Ado About Nothing" keeps coming back', 2, {
    state: { type: 'started' }, description: `${muchAdo.map((c) => `* ${c.identifier}`).join('\n')}\n${rc.markerLine('much ado about nothing')}`,
  });
  const all = [...muchAdo, ...others, root];
  const classes = classesOf(all);
  const retired = det.retiredRootKeys(all, classes);
  assert.deepEqual(retired['much ado about nothing'].successors, [rc.EMAIL_GRADE_KEY]);
  assert.equal(retired['much ado about nothing'].lastSeen, others[1].createdAt);
  // No successor still recurring: nothing to wait on.
  const quiet = [muchAdo[0], root];
  assert.deepEqual(det.retiredRootKeys(quiet, classesOf(quiet))['much ado about nothing'], { successors: [], lastSeen: null });
});

test('checkClass on a retired key fails while a successor recurs', () => {
  const now = Date.now();
  const snap = { generatedAt: new Date(now).toISOString(), complete: true, windowDays: 30, lastSeenByKey: { 'much ado about nothing': new Date(now - 4 * DAY).toISOString() }, knownKeys: ['much ado about nothing'] };
  const log = console.log; console.log = () => {};
  try {
    assert.equal(det.checkClass('much-ado-about-nothing', true, snap), 1);
    assert.equal(det.checkClass('much-ado-about-nothing', true, { ...snap, lastSeenByKey: {} }), 0);
  } finally { console.log = log; }
});

test('root-card titles name the problem, not one show', () => {
  const name = det.readableName({ example: 'Opening-night reviews stuck ≥60 min: galileo-2026 (1)' });
  assert.ok(!/galileo/i.test(name), name);
  assert.match(name, /Opening-night reviews stuck/);
});

test('a suffix matches a show only as a whole, never by the tail after an inner colon', () => {
  const subj = rc.subjectKeysFromShows([{ title: 'Turn Off the Dark' }, { title: 'Spider-Man: Turn Off the Dark' }]);
  const t = 'shows.json missing two 2008-2017 Broadway musicals: Hair (2009) and Spider-Man: Turn Off the Dark';
  assert.equal(rc.classKey(t, { subjects: subj }), rc.classKey(t));
  assert.equal(rc.classKey('Missing review from a tracked outlet: Spider-Man: Turn Off the Dark', { subjects: subj }), 'missing review from tracked outlet');
});

test('a colon inside an open parenthetical is not the problem/subject split', () => {
  const subj = rc.subjectKeysFromShows([{ title: 'Other' }]);
  const t = "Theatr scraper never sees shows whose Theatr genre is not Theatre (Billy Crystal 860 listed as 'Billy Crystal', About: Other)";
  assert.equal(rc.classKey(t, { subjects: subj }), rc.classKey(t));
});
