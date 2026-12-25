// BRO-8964: the shared board health summary every card surface prints.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const bc = require('../../scripts/lib/board-categories.js');
const h = require('../../scripts/lib/board-health-summary.js');
const { BOARD_TARGETS } = require('../../scripts/lib/board-numbers.js');

const NOW = new Date('2026-12-08T12:00:00Z');
const DAY = 86_400_000;
const ago = (d) => new Date(NOW.getTime() - d * DAY).toISOString();

/** A categorized-board fixture in the shape categorizeBoard returns, from { category: [ageDays or {age,dueDays}] }. */
function fixtureReport(spec) {
  const cards = [];
  let n = 0;
  for (const [category, list] of Object.entries(spec)) {
    for (const item of list) {
      const o = typeof item === 'number' ? { age: item } : item;
      cards.push({ identifier: `BRO-${++n}`, title: `card ${n}`, category, priority: 3, createdAt: ago(o.age), dueMs: o.dueDays == null ? null : NOW.getTime() + o.dueDays * DAY, traits: [category] });
    }
  }
  const categories = bc.CATEGORIES.map((c) => ({ ...c, exclusive: cards.filter((x) => x.category === c.key).length, overlap: 0, byPriority: {} }));
  return { open: cards.length, categories, cards, totals: { exclusive: cards.length } };
}

const spec = {
  'waiting-owner': [3, 5],
  'being-worked': [1, 2, 1],
  ready: [10, 40, 50],
  'dated-future': [{ age: 5, dueDays: 2 }, { age: 9, dueDays: 6 }, { age: 9, dueDays: 20 }],
  'dated-past': [{ age: 30, dueDays: -1 }],
  'dated-past-failed': [45, 45, 90],
  'mac-lane': [76, 80, 70],
  'parked-real-block': [100],
  paused: [20],
  'started-idle': [4],
};

const ledger = [
  { kind: 'nightly', ts: '2026-12-07T12:07:00Z', values: { open: 451 } },
  { kind: 'nightly', ts: '2026-12-01T12:07:00Z', values: { open: 480 } },
  { kind: 'nightly', ts: '2026-12-08T11:00:00Z', values: { open: 417 } }, // too recent to be "before"
];
const flat = { created: 737, done: 700, canceled: 60, truncated: false }; // closed 760: net -23 over 14 days = -1.6/day
const falling = { created: 500, done: 700, canceled: 60 }; // net -260 / 14

const FIX_WORDS = /\b(fix|fixed|fixes|solved|handled)\b/i;

test('flat flow reads "not shrinking" and never claims anything fixed', () => {
  const r = h.summarizeBoardHealth({ report: fixtureReport(spec), flow: flat, targets: BOARD_TARGETS, ledger, now: NOW });
  assert.equal(r.trend, 'flat');
  const text = r.sentences.join(' ');
  assert.match(text, /not shrinking/);
  assert.doesNotMatch(text, FIX_WORDS);
  assert.doesNotMatch(text, /shrinking by/);
});

test('no sentence uses fix/fixed wording whatever the flow is', () => {
  for (const flow of [flat, falling, { created: 900, done: 300, canceled: 10 }, null]) {
    const r = h.summarizeBoardHealth({ report: fixtureReport(spec), flow, targets: BOARD_TARGETS, ledger, now: NOW });
    assert.doesNotMatch(r.sentences.join(' '), FIX_WORDS);
    assert.doesNotMatch(h.renderOwnerHtml(r), FIX_WORDS);
  }
});

test('falling and growing flow are named, with the pace', () => {
  const down = h.summarizeBoardHealth({ report: fixtureReport(spec), flow: falling, targets: BOARD_TARGETS, ledger, now: NOW });
  assert.equal(down.trend, 'shrinking');
  assert.match(down.sentences.join(' '), /shrinking by about 18\.6 a day/);
  const up = h.summarizeBoardHealth({ report: fixtureReport(spec), flow: { created: 900, done: 300, canceled: 10 }, targets: BOARD_TARGETS, ledger, now: NOW });
  assert.equal(up.trend, 'growing');
  assert.match(up.sentences.join(' '), /growing by about/);
});

test('a pile that only shrinks through cancellations says so', () => {
  const r = h.summarizeBoardHealth({ report: fixtureReport(spec), flow: { created: 495, done: 474, canceled: 148 }, targets: BOARD_TARGETS, ledger, now: NOW });
  assert.equal(r.trend, 'shrinking');
  assert.match(r.sentences.join(' '), /the shrinking comes from canceling cards, not from finishing them/);
  const real = h.summarizeBoardHealth({ report: fixtureReport(spec), flow: falling, targets: BOARD_TARGETS, ledger, now: NOW });
  assert.doesNotMatch(real.sentences.join(' '), /comes from canceling/);
});

test('missing flow makes no shrinking claim', () => {
  const r = h.summarizeBoardHealth({ report: fixtureReport(spec), flow: null, targets: BOARD_TARGETS, ledger, now: NOW });
  assert.equal(r.trend, null);
  assert.match(r.sentences.join(' '), /no claim about whether the pile is shrinking/);
  assert.doesNotMatch(r.sentences.join(' '), /not shrinking|shrinking by/);
});

test('piles with no handler are named with counts and median age', () => {
  // BRO-8997: the Mac lane now has an applying handler (the Mac launchd drain), so the real registry
  // leaves no pile unhandled. A pile whose only handler is report-only is still named.
  const real = h.summarizeBoardHealth({ report: fixtureReport(spec), flow: flat, targets: BOARD_TARGETS, ledger, now: NOW });
  assert.deepEqual(real.noHandler, []);
  assert.doesNotMatch(real.sentences.join(' '), /Nothing acts on these piles automatically/);

  const report = fixtureReport(spec);
  report.categories = report.categories.map((c) => (c.key === 'mac-lane' ? { ...c, handlers: ['mac-lane-sweep'] } : c));
  const r = h.summarizeBoardHealth({ report, flow: flat, targets: BOARD_TARGETS, ledger, now: NOW });
  assert.deepEqual(r.noHandler.map((p) => p.key), ['mac-lane']);
  const mac = r.noHandler.find((p) => p.key === 'mac-lane');
  assert.equal(mac.count, 3);
  assert.equal(mac.medianAgeDays, 76);
  const text = r.sentences.join(' ');
  assert.match(text, /Nothing acts on these piles automatically/);
  assert.doesNotMatch(text, /Date passed, its check failed \(3/);
  assert.match(text, /Waiting for the Mac Studio \(3, typically 76 days old\)/);
});

test('every registry category sits in exactly one health group, and groups add up to the open count', () => {
  const keys = h.HEALTH_GROUPS.flatMap((g) => g.keys);
  assert.deepEqual([...new Set(keys)].sort(), bc.CATEGORIES.map((c) => c.key).sort());
  assert.equal(keys.length, new Set(keys).size);
  const r = h.summarizeBoardHealth({ report: fixtureReport(spec), flow: flat, targets: BOARD_TARGETS, ledger, now: NOW });
  assert.equal(r.groups.reduce((a, g) => a + g.count, 0), r.open);
});

test('numbers match the categorizeBoard counts', () => {
  const report = fixtureReport(spec);
  const r = h.summarizeBoardHealth({ report, flow: flat, targets: BOARD_TARGETS, ledger, now: NOW });
  const ex = (k) => report.categories.find((c) => c.key === k).exclusive;
  const grp = (k) => r.groups.find((g) => g.key === k).count;
  assert.equal(r.open, report.open);
  assert.equal(grp('owner'), ex('waiting-owner'));
  assert.equal(grp('proving'), ex('dated-future') + ex('dated-past'));
  assert.equal(grp('working'), ex('being-worked') + ex('ready') + ex('cooling-off') + ex('scheduled') + ex('codex-bounced'));
  assert.equal(r.dueThisWeek, 2); // due in 2 and 6 days
  assert.equal(r.datePassed, 1); // the one already past is counted apart
  assert.match(r.sentences.join(' '), /4 waiting for their check date \(2 come due this week, 1 already past their date\)/);
});

test('check dates remain due today until the UTC day ends', () => {
  const report = fixtureReport({
    'dated-future': Array.from({ length: 12 }, () => ({ age: 5, dueDays: -0.5 })).concat([{ age: 5, dueDays: 0.5 }, { age: 5, dueDays: 5.5 }, { age: 5, dueDays: 6.5 }]),
    'dated-past': [{ age: 5, dueDays: -1.5 }, { age: 5, dueDays: -2.5 }],
  });
  const result = h.summarizeBoardHealth({ report, now: NOW });
  assert.equal(result.datePassed, 2);
  assert.equal(result.dueThisWeek, 14);
  assert.match(result.sentences.join(' '), /14 come due this week, 2 already past their date/);
});

test('categorized recheck stamps count today separately from genuinely past dates', () => {
  const dates = [...Array(12).fill('2026-12-08'), '2026-12-07', '2026-12-09'];
  const issues = dates.map((date, i) => ({
    identifier: `BRO-${i + 1}`, title: `Card ${i + 1}`, priority: 3,
    createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z',
    state: { name: 'Paused', type: 'backlog' }, labels: { nodes: [] }, comments: { nodes: [] },
    description: `RECHECK-AFTER: ${date}\nVERIFY: node --test scripts/lib/example.test.mjs`,
  }));
  const report = bc.categorizeBoard(issues, { now: NOW });
  const result = h.summarizeBoardHealth({ report, now: NOW });
  assert.equal(report.cards.filter((c) => c.category === 'dated-future').length, 13);
  assert.equal(result.dueThisWeek, 13);
  assert.equal(result.datePassed, 1);
});

test('twelve checks become past only after their UTC date ends', () => {
  const issues = Array.from({ length: 12 }, (_, i) => ({
    identifier: `BRO-${i + 1}`, title: `Card ${i + 1}`, priority: 3,
    createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z',
    state: { name: 'Paused', type: 'backlog' }, labels: { nodes: [] }, comments: { nodes: [] },
    description: 'RECHECK-AFTER: 2026-12-18\nVERIFY: node --test scripts/lib/example.test.mjs',
  }));
  for (const [time, due, past] of [
    ['2026-12-18T00:00:00Z', 12, 0],
    ['2026-12-18T23:59:59Z', 12, 0],
    ['2026-12-19T00:00:00Z', 0, 12],
  ]) {
    const now = new Date(time);
    const report = bc.categorizeBoard(issues, { now });
    const result = h.summarizeBoardHealth({ report, now });
    assert.equal(result.dueThisWeek, due, time);
    assert.equal(result.datePassed, past, time);
  }
});

test('change since yesterday and last week comes from the nightly ledger, and is omitted when absent', () => {
  const r = h.summarizeBoardHealth({ report: fixtureReport(spec), flow: flat, targets: BOARD_TARGETS, ledger, now: NOW });
  assert.equal(r.vsYesterday, r.open - 451);
  assert.equal(r.vsWeek, r.open - 480);
  const none = h.summarizeBoardHealth({ report: fixtureReport(spec), flow: flat, targets: BOARD_TARGETS, ledger: [], now: NOW });
  assert.equal(none.vsYesterday, null);
  assert.doesNotMatch(none.headline, /since yesterday|a week ago/);
});

test('targets: distance and the daily pace needed', () => {
  const big = fixtureReport({ ready: Array.from({ length: 300 }, () => 3), 'being-worked': [1] });
  const r = h.summarizeBoardHealth({ report: big, flow: flat, targets: BOARD_TARGETS, ledger, now: NOW });
  const t = r.targets.find((x) => x.limit === 250);
  assert.equal(t.toGo, 51);
  assert.equal(t.daysLeft, 18);
  assert.equal(t.needPerDay, 2.8);
  assert.match(r.sentences.join(' '), /Goal of 250 or fewer open by Dec 26: 51 to go in 18 days/);
  assert.match(r.sentences.join(' '), /Goal of 150 or fewer open by Jan 9/);
  const small = h.summarizeBoardHealth({ report: fixtureReport({ ready: [1, 2] }), flow: flat, targets: BOARD_TARGETS, ledger, now: NOW });
  assert.match(small.sentences.join(' '), /Goal of 250 or fewer open by Dec 26: met/);
});

test('aging counts and ready-queue median', () => {
  const r = h.summarizeBoardHealth({ report: fixtureReport(spec), flow: flat, targets: BOARD_TARGETS, ledger, now: NOW });
  // ages > 30: 40, 50 (ready), 45, 45, 90 (failed), 76, 80, 70 (mac), 100 (block) = 9; > 60: 90, 76, 80, 70, 100 = 5
  assert.equal(r.aging.older30, 9);
  assert.equal(r.aging.older60, 5);
  assert.equal(r.aging.readyMedianDays, 40);
});

test('top filers: top 3 only, in plain words', () => {
  const r = h.summarizeBoardHealth({ report: fixtureReport(spec), flow: flat, targets: BOARD_TARGETS, ledger, now: NOW,
    filers: [{ source: 'workflow:data-health-check', count: 90 }, { source: 'session', count: 60 }, { source: 'digest-autofix', count: 30 }, { source: 'x', count: 2 }] });
  assert.equal(r.filers.length, 3);
  assert.match(r.sentences.join(' '), /data health check \(90\), work sessions \(60\), digest autofix \(30\)/);
  assert.doesNotMatch(r.sentences.join(' '), /workflow:/);
});

test('owner HTML carries no card ids or file paths', () => {
  const r = h.summarizeBoardHealth({ report: fixtureReport(spec), flow: flat, targets: BOARD_TARGETS, ledger, now: NOW, filers: [{ source: 'workflow:data-health-check', count: 9 }] });
  const html = h.renderOwnerHtml(r);
  assert.ok(r.sentences.some((x) => x.startsWith('Where the open cards are:')));
  assert.match(html, /Where the open cards are:/);
  assert.doesNotMatch(h.renderOwnerHtml(r, undefined, { omitPlaces: true }), /Where the open cards are:/, 'the email body lists the places itself (BRO-9895)');
  assert.doesNotMatch(html, /BRO-\d+/);
  assert.doesNotMatch(html, /scripts\/|\.js\b|\.mjs\b/);
  assert.match(html, /not shrinking/);
});

test('shortDate and median helpers', () => {
  assert.equal(h.shortDate('2027-01-09'), 'Jan 9');
  assert.equal(h.median([3, 1, 2]), 2);
  assert.equal(h.median([]), null);
});

// Class guard (BRO-8964): every surface that reports on cards prints the ONE shared summary, so they cannot disagree.
import fs from 'node:fs';
import path from 'node:path';
test('digest, board-report and the ops snapshot all use board-health-summary', () => {
  const root = path.resolve(import.meta.dirname, '../..');
  for (const f of ['scripts/send-morning-digest.js', 'scripts/board-report.js', 'scripts/ops-status-snapshot.js']) {
    assert.match(fs.readFileSync(path.join(root, f), 'utf8'), /board-health-summary\.js/, `${f} must use the shared board health summary`);
  }
});

test('ops status board section carries the health fields', () => {
  const ops = require('../../scripts/lib/ops-status.js');
  const report = { ...fixtureReport(spec), flow: { created: 3, done: 2 }, health: { healthHeadline: 'x' } };
  assert.deepEqual(ops.buildBoard(report).health, { healthHeadline: 'x' });
  assert.equal(ops.buildBoard({ ...report, health: undefined }).health, null);
});

test('a truncated flow read makes no direction claim and no pace claim', () => {
  const r = h.summarizeBoardHealth({ report: fixtureReport(spec), flow: { ...flat, truncated: true }, targets: BOARD_TARGETS, ledger, now: NOW });
  assert.equal(r.trend, null);
  const text = r.sentences.join(' ');
  assert.match(text, /makes no claim about whether the pile is shrinking/);
  assert.doesNotMatch(text, /The pile is (shrinking|growing) by|pile moves/);
});

test('top filers are dropped when their read was truncated', () => {
  const f = [{ source: 'x', count: 5 }];
  const r = h.summarizeBoardHealth({ report: fixtureReport(spec), flow: flat, targets: BOARD_TARGETS, ledger, filers: f, filersTruncated: true, now: NOW });
  assert.equal(r.filers, null);
});

test('a cancel-driven shrink is not painted as good news', () => {
  const flow = { created: 100, done: 50, canceled: 80, truncated: false };
  const r = h.summarizeBoardHealth({ report: fixtureReport(spec), flow, targets: BOARD_TARGETS, ledger, now: NOW });
  assert.equal(r.cancelShrink, true);
  assert.doesNotMatch(h.renderOwnerHtml(r), /#e8f6e8/);
});
