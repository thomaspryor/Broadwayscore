// BRO-8907: one definition of the press-night window. Requires the real modules (CLAUDE.md rule 15).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const clock = require('../../scripts/lib/press-night-clock.js');
const freeze = require('../../scripts/lib/lane-code-freeze.js');
const prio = require('../../scripts/lib/press-night-priority.js');
const { defaultEmbargoAt } = require('../../scripts/lib/press-night-record.js');
const { pressNightWindow, WINDOWS } = clock;

const H = 3600000;
const bw = (id, openingDate, extra = {}) => ({ id, category: 'broadway', openingDate, ...extra });
const emb = (s) => Date.parse(defaultEmbargoAt(s));

test('named windows have the agreed edges', () => {
  assert.deepEqual(WINDOWS.laneFreeze, { beforeMin: 2880, afterMin: 360, scope: 'broadway' });
  assert.equal(WINDOWS.protect.beforeMin, 180);
  assert.equal(WINDOWS.protect.afterMin, 360);
  assert.equal(WINDOWS.priority.beforeMin, 60);
});

test('window edges are inclusive and measured from the embargo', () => {
  const s = bw('a-2026', '2026-12-06');
  const e = emb(s);
  assert.equal(pressNightWindow([s], e - 48 * H, { window: 'laneFreeze' }).state, 'active');
  assert.equal(pressNightWindow([s], e - 48 * H - 1, { window: 'laneFreeze' }).state, 'clear');
  assert.equal(pressNightWindow([s], e + 6 * H, { window: 'laneFreeze' }).state, 'active');
  assert.equal(pressNightWindow([s], e + 6 * H + 1, { window: 'laneFreeze' }).state, 'clear');
  assert.equal(pressNightWindow([s], e - 3 * H - 1, { window: 'protect' }).state, 'clear');
  assert.equal(pressNightWindow([s], e - 3 * H, { window: 'protect' }).state, 'active');
});

test('Galileo: an assumed embargo still covers a drop 88 min after the market hour', () => {
  const s = bw('galileo-2026', '2026-12-06');
  const r = pressNightWindow([s], Date.parse('2026-12-07T04:28:00Z'), { window: 'protect' });
  assert.equal(r.state, 'active');
  assert.equal(r.nights[0].assumed, true);
});

test('ET/UTC midnight: a night straddling UTC midnight is one night, in window on both sides', () => {
  const s = bw('b-2026', '2026-12-06');
  const e = emb(s);
  for (const t of [Date.parse('2026-12-06T23:59:59Z'), Date.parse('2026-12-07T00:00:01Z')]) {
    if (t >= e - 3 * H && t <= e + 6 * H) assert.equal(pressNightWindow([s], t, { window: 'protect' }).nights.length, 1);
  }
  assert.equal(pressNightWindow([s], e, { window: 'protect' }).nights[0].night, '2026-12-06');
});

test('DST change: the window is real elapsed time, not wall clock', () => {
  // US spring forward 2027-03-14 02:00 ET. A press night on 2027-03-13 has its embargo before the change, 48h earlier is EST,
  // and a 2027-03-14 night is EDT: the embargo UTC hour moves by one.
  const before = bw('c-2027', '2027-03-13');
  const after = bw('d-2027', '2027-03-15');
  const eb = emb(before); const ea = emb(after);
  assert.equal((ea - eb) % H, 0);
  assert.notEqual((ea - eb) / H, 48, 'embargo UTC hour shifts across the DST change');
  for (const s of [before, after]) {
    const e = emb(s);
    assert.equal(pressNightWindow([s], e - 48 * H, { window: 'laneFreeze' }).state, 'active');
    assert.equal(pressNightWindow([s], e - 48 * H - 1, { window: 'laneFreeze' }).state, 'clear');
  }
});

test('two overlapping nights merge into one span', () => {
  const a = bw('a-2026', '2026-12-06');
  const b = bw('b-2026', '2026-12-07');
  const t = emb(a) + 2 * H;
  const r = pressNightWindow([a, b], t, { window: 'laneFreeze' });
  assert.equal(r.nights.length, 2);
  assert.equal(r.spans.length, 1);
  assert.deepEqual(r.spans[0].showIds.sort(), ['a-2026', 'b-2026']);
  assert.equal(r.spans[0].startMs, emb(a) - 48 * H);
  assert.equal(r.spans[0].endMs, emb(b) + 6 * H);
});

test('market scope: Off-Broadway only counts in protect when 2+ shows share the night', () => {
  const ob = { id: 'ob-2026', category: 'off-broadway', openingDate: '2026-12-06' };
  const ob2 = { id: 'ob2-2026', category: 'off-broadway', openingDate: '2026-12-06' };
  const t = emb(ob) - H;
  assert.equal(pressNightWindow([ob], t, { window: 'protect' }).state, 'clear');
  assert.equal(pressNightWindow([ob, ob2], t, { window: 'protect' }).nights.length, 2);
  assert.equal(pressNightWindow([ob, bw('b-2026', '2026-12-06')], t, { window: 'protect' }).nights.length, 2);
  assert.equal(pressNightWindow([ob, ob2], t, { window: 'laneFreeze' }).state, 'clear', 'freeze never covers Off-Broadway');
  assert.equal(pressNightWindow([{ ...ob, category: null }], t, { window: 'priority' }).state, 'clear', 'null category is never Broadway');
});

test('unknown embargo data: Broadway with a broken date reads unknown, never silently clear', () => {
  const broken = bw('x-2026', 'not-a-date');
  const r = pressNightWindow([broken], Date.now(), { window: 'protect' });
  assert.equal(r.state, 'unknown');
  assert.deepEqual(r.skipped, ['x-2026']);
  assert.equal(pressNightWindow([bw('ok-2026', '2026-12-06')], NaN, { window: 'protect' }).state, 'unknown');
  const ok = bw('ok-2026', '2026-12-06');
  assert.equal(pressNightWindow([broken, ok], emb(ok), { window: 'protect' }).state, 'active', 'a live night wins over a skipped one');
  assert.deepEqual(pressNightWindow([broken, ok], emb(ok), { window: 'protect' }).skipped, ['x-2026']);
});

test('lane-code-freeze takes its window from the shared source', () => {
  const s = bw('a-2026', '2026-12-06');
  const e = emb(s);
  const shared = pressNightWindow([s], e - 47 * H, { window: 'laneFreeze', includeClosed: true });
  const f = freeze.nightsInWindow([s], e - 47 * H);
  assert.deepEqual(f.nights.map((n) => n.show), shared.nights.map((n) => n.showId));
  assert.equal(freeze.nightsInWindow([s], e - 49 * H).nights.length, 0);
  const lane = ['scripts/lib/opening-night-lane/driver.js'];
  const r = freeze.evaluateFreeze({ changedFiles: lane, laneFiles: lane, shows: [bw('x-2026', 'nope')], nowMs: e });
  assert.equal(r.status, 'unknown', 'unusable Broadway data is unknown, not clear');
  assert.equal(freeze.FREEZE_BEFORE_MS, undefined, 'old constant is gone');
});

test('press-night-priority takes its windows from the shared source', () => {
  const s = bw('a-2026', '2026-12-06');
  const e = emb(s);
  assert.equal(prio.tonightShows([s], e - H).length, 1);
  assert.equal(prio.tonightShows([s], e - H - 1).length, 0);
  assert.equal(prio.protectedShows([s], e - 3 * H).length, 1);
  assert.equal(prio.protectedShows([s], e - 3 * H - 1).length, 0);
  assert.equal(prio.WINDOW_BEFORE_MIN, WINDOWS.priority.beforeMin);
  assert.equal(prio.WINDOW_AFTER_MIN, WINDOWS.priority.afterMin);
});

test('callers import the shared module and carry no offset of their own', () => {
  for (const f of ['scripts/lib/lane-code-freeze.js', 'scripts/lib/press-night-priority.js']) {
    const src = fs.readFileSync(new URL(`../../${f}`, import.meta.url), 'utf8');
    assert.match(src, /require\('\.\/press-night-clock'\)/, `${f} imports the shared window`);
    assert.doesNotMatch(src, /\b(?:48|6|3|1)\s*\*\s*3600000|\b3600000\b|\bPROTECT_BEFORE_MIN\b|FREEZE_(?:BEFORE|AFTER)_MS/, `${f} re-defines a window offset`);
  }
});

test('audit: no press-night window constant outside the owner beyond the known baseline', () => {
  const { scan } = require('../../scripts/audit-press-night-window-offsets.js');
  assert.deepEqual(scan().fresh, [], 'a new file defines its own press-night window: import WINDOWS from press-night-clock.js');
});
