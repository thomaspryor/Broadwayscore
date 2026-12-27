// BRO-6516: the weekly regional SERP run searches a rotating slice once the
// pool outgrows what fits in the job timeout. Pins: every show lands in exactly
// one slice, no slice exceeds the cap, and consecutive weeks cover the pool.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { weeklySlice } = require('../discover-regional-serp-reviews.js');

const pool = (n) => Array.from({ length: n }, (_, i) => ({ id: `show-${String(i).padStart(3, '0')}` }));
const WEEK = 7 * 86400000;

test('a pool under the cap is searched whole', () => {
  const r = weeklySlice(pool(12), new Date(), 30);
  assert.equal(r.shows.length, 12);
  assert.equal(r.slices, 1);
});

test('a 204-show pool splits into 7 slices of at most 30 that cover every show once', () => {
  const shows = pool(204);
  const seen = new Map();
  for (let w = 0; w < 7; w++) {
    const r = weeklySlice(shows, new Date(w * WEEK), 30);
    assert.equal(r.slices, 7);
    assert.ok(r.shows.length <= 30, `slice ${w} has ${r.shows.length}`);
    for (const s of r.shows) seen.set(s.id, (seen.get(s.id) || 0) + 1);
  }
  assert.equal(seen.size, 204);
  assert.ok([...seen.values()].every((c) => c === 1));
});

test('input order does not change the slice', () => {
  const shows = pool(90);
  const now = new Date(3 * WEEK);
  const a = weeklySlice(shows, now, 30).shows.map((s) => s.id);
  const b = weeklySlice([...shows].reverse(), now, 30).shows.map((s) => s.id);
  assert.deepEqual(a, b);
});

// BRO-9306: a short local run must be searched while it plays, not once every
// ~30 weeks. Under-reviewed regional shows playing now get up to 20 slots;
// the rotation keeps the rest so the wider pool is never starved.
const { weeklyPick } = require('../discover-regional-serp-reviews.js');
const NOW = new Date('2026-12-14T12:00:00Z');
const reg = (s) => ({ market: 'regional', ...s });

test('an under-reviewed regional show playing now is picked every week', () => {
  const shows = pool(900).map((s) => reg({ ...s, status: 'closed', closingDate: '2026-06-01' }));
  shows.push(reg({ id: 'zz-holiday-carol', status: 'open', openingDate: '2026-12-01', closingDate: '2027-01-31' }));
  shows.push(reg({ id: 'zz-scored-show', status: 'open', openingDate: '2026-12-01', closingDate: '2027-01-31' }));
  const counts = { 'zz-scored-show': 5, 'zz-holiday-carol': 1 };
  for (let w = 0; w < 4; w++) {
    const r = weeklyPick(shows, counts, new Date(NOW.getTime() + w * WEEK), 30);
    const ids = r.shows.map((s) => s.id);
    assert.ok(ids.includes('zz-holiday-carol'), `week ${w}: under-reviewed current show missing`);
    assert.ok(r.shows.length <= 30 && r.shows.length >= 25, `week ${w}: picked ${r.shows.length}`);
    assert.equal(new Set(ids).size, ids.length);
    assert.equal(r.priority, 1);
  }
});

test('closed, not-yet-open, long-running and tour shows are not prioritised', () => {
  const shows = [
    reg({ id: 'closed', status: 'open', openingDate: '2026-11-01', closingDate: '2026-12-01' }),
    reg({ id: 'future', status: 'upcoming', openingDate: '2027-01-10' }),
    reg({ id: 'open-ended-old', status: 'open', openingDate: '2026-03-01' }),
    { id: 'tour', market: 'tour', status: 'open', openingDate: '2026-12-01' },
  ];
  assert.equal(weeklyPick(shows, {}, NOW, 30).priority, 0);
});

test('many needy shows: priority is capped so the rotation still gets slots, and needy shows all come up', () => {
  const needy = pool(50).map((s) => reg({ ...s, id: `n-${s.id}`, status: 'open', openingDate: '2026-12-01', closingDate: '2027-03-01' }));
  const rest = pool(600).map((s) => reg({ ...s, status: 'closed', closingDate: '2026-06-01' }));
  const seen = new Set();
  for (let w = 0; w < 3; w++) {
    const r = weeklyPick([...needy, ...rest], {}, new Date(NOW.getTime() + w * WEEK), 30);
    assert.ok(r.priority <= 20 && r.priority > 0, `week ${w}: priority ${r.priority}`);
    assert.ok(r.shows.length - r.priority >= 10, `week ${w}: rotation starved`);
    r.shows.filter((s) => s.id.startsWith('n-')).forEach((s) => seen.add(s.id));
  }
  assert.equal(seen.size, 50);
});

test('unreadable review counts fall back to the plain rotation', () => {
  const shows = pool(90).map((s) => reg({ ...s, status: 'open', openingDate: '2026-12-01' }));
  const r = weeklyPick(shows, null, NOW, 30);
  assert.equal(r.priority, 0);
  assert.deepEqual(r.shows.map((s) => s.id), weeklySlice(shows, NOW, 30).shows.map((s) => s.id));
});
