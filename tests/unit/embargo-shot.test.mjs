// BRO-8772: the embargo shot decision, the clock's slots, and the workflow wiring.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const shot = require('../../scripts/lib/embargo-shot.js');
const clock = require('../../scripts/lib/press-night-clock.js');
const MIN = 60000;
const E = Date.parse('2026-12-05T03:00:00Z');
const base = { kind: 'es1', showId: 's1', embargoMs: E, nowMs: E - 60000, runs: [] };

test('due slot dispatches; kill switch, stale slot, unknown kind and bad times skip', () => {
  assert.equal(shot.decideEmbargoShot(base).action, 'dispatch');
  assert.equal(shot.decideEmbargoShot({ ...base, disabled: true }).action, 'skip');
  assert.equal(shot.decideEmbargoShot({ ...base, nowMs: E + 10 * MIN }).action, 'skip'); // es1 slot E-1, 11 min late
  assert.equal(shot.decideEmbargoShot({ ...base, nowMs: E + 8 * MIN }).action, 'dispatch');
  assert.equal(shot.decideEmbargoShot({ ...base, kind: 'kick' }).action, 'skip');
  assert.equal(shot.decideEmbargoShot({ ...base, embargoMs: NaN }).action, 'skip');
});
test('a poller run for the same show inside the window skips; another show or an old run does not; unreadable list dispatches', () => {
  const run = (title, t) => ({ displayTitle: title, createdAt: new Date(t).toISOString() });
  assert.equal(shot.decideEmbargoShot({ ...base, runs: [run('Opening Night Poller — s1', E - 13 * MIN)] }).action, 'skip');
  assert.equal(shot.decideEmbargoShot({ ...base, runs: [run('Opening Night Poller — s2', E - 3 * MIN)] }).action, 'dispatch');
  assert.equal(shot.decideEmbargoShot({ ...base, runs: [run('Opening Night Poller — s1', E - 16 * MIN)] }).action, 'dispatch');
  assert.equal(shot.decideEmbargoShot({ ...base, runs: null }).action, 'dispatch');
});
test('dispatch args carry embargo_shot and fast_path', () => {
  const a = shot.dispatchArgs('s1').join(' ');
  assert.match(a, /show_id=s1/); assert.match(a, /embargo_shot=true/); assert.match(a, /fast_path=true/);
});
test('clock slots match the shot slots and plan an embargo-shot action for lane markets', () => {
  for (const [k, min] of Object.entries(shot.SHOT_SLOTS)) assert.equal(clock.KINDS[k].leadMin, -min, k);
  assert.deepEqual(clock.kindAction('es1', 'broadway'), { action: 'embargo-shot', market: 'broadway' });
  for (const c of clock.DEFAULT_CATEGORIES) assert.equal(clock.kindAction('es1', c).action, 'embargo-shot', c);
  assert.equal(clock.KINDS.es2, undefined, 'a second shot would queue behind the first in the same group');
  const shows = [{ id: 'x', openingDate: '2026-12-04', category: 'broadway', status: 'previews' }];
  const kinds = clock.planKicks(shows, E - 5 * 3600000).filter((k) => k.kind.startsWith('es'));
  assert.deepEqual(kinds.map((k) => k.kind), ['es1']);
  const o = clock.planKicks([{ ...shows[0], reviewEmbargoAt: '2026-12-05T04:00:00Z' }], E - 5 * 3600000).filter((k) => k.kind === 'es1');
  assert.equal(o[0].kickAtMs, Date.parse('2026-12-05T03:59:00Z')); // the real embargo (override) moves the shot
});
test('workflows are wired: clock calls the CLI, poller group splits on embargo_shot', () => {
  const clk = readFileSync(new URL('../../.github/workflows/press-night-clock.yml', import.meta.url), 'utf8');
  assert.match(clk, /scripts\/embargo-shot\.js --show="\$SHOW" --kind="\$KIND"/);
  const p = readFileSync(new URL('../../.github/workflows/opening-night-poller.yml', import.meta.url), 'utf8');
  assert.match(p, /embargo_shot:/);
  assert.match(p, /group: opening-night-poller-[^\n]*embargo_shot/);
});

test('queued, cancelled and skipped poller runs do not count as coverage (ship-check)', () => {
  const emb = Date.parse('2026-12-05T03:00:00Z');
  const base = { kind: 'es1', showId: 'x-show', embargoMs: emb, nowMs: emb - 60000 };
  const t = new Date(emb - 5 * 60000).toISOString();
  const mk = (o) => ({ displayTitle: 'Opening Night Poller \u2014 x-show', createdAt: t, ...o });
  for (const o of [{ status: 'queued' }, { status: 'completed', conclusion: 'cancelled' }, { status: 'completed', conclusion: 'skipped' }]) {
    assert.equal(shot.decideEmbargoShot({ ...base, runs: [mk(o)] }).action, 'dispatch', JSON.stringify(o));
  }
  assert.equal(shot.decideEmbargoShot({ ...base, runs: [mk({ status: 'in_progress' })] }).action, 'skip');
});
