// BRO-9258 (owner rule 2026-12-12): runtimes over 3.5h are held for a check.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const fs = require('fs');
const os = require('os');
const path = require('path');
const { runtimeNeedsCheck, holdUncheckedLongRuntimes, runtimesToCheck } = require('./runtime-check-guard.js');
const { createShowsWriteGuard } = require('./shows-write-guard.js');
const env = {};

test('threshold is 3.5h, verified runtimes pass', () => {
  assert.equal(runtimeNeedsCheck('3h 30m', {}), false);
  assert.equal(runtimeNeedsCheck('3h 31m', {}), true);
  const verified = { runtimeVerified: { runtime: '5h', source: 'https://example.org/x' } };
  assert.equal(runtimeNeedsCheck('5h', verified), false);
  assert.equal(runtimeNeedsCheck('7h', verified), true); // a different value needs its own check
  assert.equal(runtimeNeedsCheck('12h', {}), true); // parse-runtime clamps >8h to null; this must not
  assert.equal(runtimeNeedsCheck('5h', { runtimeVerified: 'a bare string' }), true);
  assert.equal(runtimeNeedsCheck(null, {}), false);
});

test('a scraper setting 5h on a new show is held, runtime left empty (Rope)', () => {
  const shows = [{ id: 'rope', runtime: '5h' }];
  const held = holdUncheckedLongRuntimes(shows, () => [{ id: 'rope', runtime: null }], { today: '2026-12-12', env });
  assert.deepEqual(held, [{ id: 'rope', value: '5h', kept: null }]);
  assert.equal(shows[0].runtime, null);
  assert.deepEqual(shows[0].runtimeHeld, { value: '5h', heldAt: '2026-12-12' });
});

test('a long value replacing a normal one keeps the normal one', () => {
  const shows = [{ id: 'a', runtime: '4h' }];
  holdUncheckedLongRuntimes(shows, () => [{ id: 'a', runtime: '1h 30m' }], { env });
  assert.equal(shows[0].runtime, '1h 30m');
  assert.equal(shows[0].runtimeHeld.value, '4h');
});

test('long runtimes already on disk are not touched, only reported', () => {
  const shows = [{ id: 'opera', title: 'Tristan', runtime: '4h 50m' }];
  const held = holdUncheckedLongRuntimes(shows, () => [{ id: 'opera', runtime: '4h 50m' }], { env });
  assert.deepEqual(held, []);
  assert.equal(shows[0].runtime, '4h 50m');
  assert.deepEqual(runtimesToCheck(shows).map((r) => r.kind), ['unverified']);
});

test('a verified long runtime publishes and clears an old hold', () => {
  const shows = [{ id: 'b', runtime: '4h', runtimeVerified: { runtime: '4h', source: 'TDF Running Time 04:00' }, runtimeHeld: { value: '4h' } }];
  holdUncheckedLongRuntimes(shows, () => [{ id: 'b', runtime: null }], { env });
  assert.equal(shows[0].runtime, '4h');
  assert.equal(shows[0].runtimeHeld, undefined);
  assert.deepEqual(runtimesToCheck(shows), []);
});

test('kill switch', () => {
  const shows = [{ id: 'c', runtime: '5h' }];
  assert.deepEqual(holdUncheckedLongRuntimes(shows, () => [], { env: { RUNTIME_CHECK_GUARD_DISABLED: 'true' } }), []);
  assert.equal(shows[0].runtime, '5h');
});

test('a long value replacing a long on-disk value keeps the on-disk value', () => {
  const shows = [{ id: 'cc', runtime: '5h 25m' }];
  holdUncheckedLongRuntimes(shows, () => [{ id: 'cc', runtime: '5h 20m' }], { env });
  assert.equal(shows[0].runtime, '5h 20m');
  assert.equal(shows[0].runtimeHeld.value, '5h 25m');
});

test('re-holding the same value keeps the first heldAt', () => {
  const shows = [{ id: 'd', runtime: '5h' }];
  holdUncheckedLongRuntimes(shows, () => [{ id: 'd', runtime: null, runtimeHeld: { value: '5h', heldAt: '2026-12-01' } }], { today: '2026-12-12', env });
  assert.equal(shows[0].runtimeHeld.heldAt, '2026-12-01');
});

test('through the real shows.json write guard: held on save, repeat save is stable, other rows untouched', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-guard-'));
  const file = path.join(dir, 'shows.json');
  fs.writeFileSync(file, JSON.stringify({ _meta: {}, shows: [
    { id: 'rope', title: 'Rope', status: 'open', type: 'play', runtime: null },
    { id: 'opera', title: 'Tristan', status: 'closed', type: 'opera', runtime: '4h 50m' },
  ] }, null, 2));
  const g = createShowsWriteGuard(file);
  const d = g.loadShows();
  d.shows.find((s) => s.id === 'rope').runtime = '5h';
  g.saveShows(d);
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8')).shows;
  let rope = read().find((s) => s.id === 'rope');
  assert.equal(rope.runtime, null);
  assert.equal(rope.runtimeHeld.value, '5h');
  assert.equal(read().find((s) => s.id === 'opera').runtime, '4h 50m');
  const d2 = g.loadShows();
  d2.shows.find((s) => s.id === 'rope').runtime = '5h';
  g.saveShows(d2);
  rope = read().find((s) => s.id === 'rope');
  assert.equal(rope.runtime, null);
  assert.equal(rope.runtimeHeld.value, '5h');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('compact "4h30m" is 270 minutes, not 30', () => {
  assert.equal(runtimeNeedsCheck('4h30m', {}), true);
});

test('a normal runtime set after a hold clears the stale hold', () => {
  const shows = [{ id: 'e', runtime: '1h 35m', runtimeHeld: { value: '5h', heldAt: '2026-12-12' } }];
  holdUncheckedLongRuntimes(shows, () => [{ id: 'e', runtime: null, runtimeHeld: { value: '5h', heldAt: '2026-12-12' } }], { env });
  assert.equal(shows[0].runtimeHeld, undefined);
});

test('holding a runtime also holds the intermission count written with it', () => {
  const shows = [{ id: 'f', runtime: '4h', intermissions: 2 }];
  holdUncheckedLongRuntimes(shows, () => [{ id: 'f', runtime: '1h 30m', intermissions: 0 }], { env });
  assert.equal(shows[0].runtime, '1h 30m');
  assert.equal(shows[0].intermissions, 0);
  assert.equal(shows[0].runtimeHeld.intermissions, 2);
});

test('a new row held for a long runtime also holds its intermission count', () => {
  const shows = [{ id: 'g', runtime: '5h', intermissions: 2 }];
  holdUncheckedLongRuntimes(shows, () => [], { env });
  assert.equal(shows[0].runtime, null);
  assert.equal(shows[0].intermissions, null);
  assert.equal(shows[0].runtimeHeld.intermissions, 2);
});

test('"3h45" is 225 minutes', () => {
  assert.equal(runtimeNeedsCheck('3h45', {}), true);
});

test('an unrelated save keeps an unresolved hold even when the published runtime is verified', () => {
  const row = { id: 'h', runtime: '4h', runtimeVerified: { runtime: '4h', source: 'https://example.org/v' }, runtimeHeld: { value: '5h', heldAt: '2026-12-10' } };
  const shows = [{ ...row }];
  holdUncheckedLongRuntimes(shows, () => [row], { env });
  assert.equal(shows[0].runtimeHeld.value, '5h');
});

test('holding a runtime also holds the runtimeSource written with it', () => {
  const shows = [{ id: 't', runtime: '5h', runtimeSource: 'https://tour.example/x' }];
  holdUncheckedLongRuntimes(shows, () => [{ id: 't', runtime: null }], { env });
  assert.equal(shows[0].runtimeSource, undefined);
  assert.equal(shows[0].runtimeHeld.source, 'https://tour.example/x');
});
