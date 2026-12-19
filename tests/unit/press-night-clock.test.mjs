// BRO-6802: the punctual press-night clock plans kicks from show data, never from a cron tick.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { planKicks, nextKick, sleepPlan, confirmKick, kickKey, KICK_LEAD_MIN } = require('../../scripts/lib/press-night-clock.js');

const show = (id, openingDate, category = 'broadway', extra = {}) => ({ id, openingDate, category, status: 'previews', ...extra });
const SHOWS = [
  show('b-nov9', '2026-11-09'),
  show('a-nov8', '2026-11-08'),
  show('ob-nov4', '2026-11-04', 'off-broadway'),
  show('we-nov10', '2026-11-10', 'west-end'),
  show('closed-one', '2026-11-08', 'broadway', { status: 'closed' }),
];
const T = (iso) => Date.parse(iso);
// BRO-6858: Broadway nights also plan preflight events; the kick tests look at kicks only.
const kicks = (...a) => planKicks(...a).filter((x) => x.kind === 'kick');
const nextKickOnly = (...a) => kicks(...a)[0] || null;
// BRO-7160: post-lane sweep slots (sw1/sw2/sw3/swv) are pinned in post-lane-sweep.test.mjs.
const noSweep = (list) => list.filter((x) => !x.kind.startsWith('sw'));

test('kick is embargo -2h (22:00 ET = 03:00Z after DST ends), earliest first, every lane market by default (BRO-7779)', () => {
  const k = kicks(SHOWS, T('2026-11-02T12:00:00Z'));
  assert.deepEqual(k.map((x) => x.showId), ['ob-nov4', 'a-nov8', 'b-nov9', 'we-nov10']);
  const a = k.find((x) => x.showId === 'a-nov8');
  assert.equal(new Date(a.kickAtMs).toISOString(), '2026-11-09T01:00:00.000Z');
  assert.equal(Date.parse(a.embargoAt) - a.kickAtMs, KICK_LEAD_MIN * 60000);
});

test('an explicit category list limits the plan; closed shows never', () => {
  const k = kicks(SHOWS, T('2026-11-02T12:00:00Z'), { categories: ['broadway', 'off-broadway'] });
  assert.deepEqual(k.map((x) => x.showId), ['ob-nov4', 'a-nov8', 'b-nov9']);
});

test('fired kicks are skipped and a late tick still kicks until embargo +2h50', () => {
  const fired = [kickKey('a-nov8', '2026-11-08')];
  assert.equal(nextKickOnly(SHOWS, T('2026-11-09T00:00:00Z'), { fired }).showId, 'b-nov9');
  assert.equal(nextKickOnly(SHOWS, T('2026-11-09T05:30:00Z')).showId, 'a-nov8'); // embargo +2.5h: late but still useful
  assert.equal(nextKickOnly(SHOWS, T('2026-11-09T06:00:00Z')).showId, 'b-nov9'); // a-nov8 is past +2h50
});

test('nothing beyond the horizon, no shows gives null', () => {
  assert.equal(nextKick(SHOWS, T('2026-10-01T00:00:00Z')), null);
  assert.equal(nextKick([], Date.now()), null);
});

test('an embargo override moves the kick', () => {
  const s = [show('o', '2026-11-09', 'broadway', { reviewEmbargoAt: '2026-11-10T01:30:00Z' })];
  const k = nextKickOnly(s, T('2026-11-08T00:00:00Z'));
  assert.equal(new Date(k.kickAtMs).toISOString(), '2026-11-09T23:30:00.000Z');
});

test('sleepPlan sleeps straight to a near kick and rechains for a far one', () => {
  const now = T('2026-11-02T00:00:00Z');
  assert.deepEqual(sleepPlan(now + 3 * 3600000, now), { sleepMs: 3 * 3600000, action: 'kick' });
  assert.deepEqual(sleepPlan(now + 9 * 3600000, now), { sleepMs: 300 * 60000, action: 'rechain' });
  assert.deepEqual(sleepPlan(now - 1000, now), { sleepMs: 0, action: 'kick' });
});

test('express preemption spares orchestrator runs targeted at another show (BRO-6802)', () => {
  const ep = require('../../scripts/lib/express-preemption.js');
  const wf = 'opening-night-orchestrator.yml';
  assert.equal(ep.shouldCancel(wf, 'Opening Night Orchestrator targeted a-show (broadway)', 'b-show'), false);
  assert.equal(ep.shouldCancel(wf, 'Opening Night Orchestrator targeted a-show (broadway)', 'a-show'), true);
  assert.equal(ep.shouldCancel(wf, 'Opening Night Orchestrator (broadway)', 'b-show'), true);
  assert.deepEqual(ep.planRedispatch(wf, 'Opening Night Orchestrator targeted a-show (broadway)').fields, { market: 'broadway', show_id: 'a-show' });
});

// BRO-6809: after waking, replan from freshly read data; never kick a stale plan.
test('confirmKick kicks only the same show+night when due; embargo moved later, show gone or swapped replans', () => {
  // BRO-6858: a Broadway night's first due event is now its -24h preflight, so confirm that kind.
  const BW = { categories: ['broadway'] };
  const planned = { showId: 'a-nov8', night: '2026-11-08', kind: 'pf24' };
  const kickAt = nextKick(SHOWS, T('2026-11-01T00:00:00Z'), BW).kickAtMs;
  assert.equal(confirmKick(SHOWS, kickAt, planned, BW), 'kick');
  assert.equal(confirmKick(SHOWS, kickAt - 1000, planned, BW), 'replan');
  const moved = SHOWS.map((x) => (x.id === 'a-nov8' ? { ...x, embargoOverride: undefined, openingDate: '2026-11-09' } : x));
  assert.equal(confirmKick(moved, kickAt, planned, BW), 'replan');
  assert.equal(confirmKick(SHOWS.filter((x) => x.id !== 'a-nov8'), kickAt, planned, BW), 'replan');
  assert.equal(confirmKick(SHOWS, kickAt, null, BW), 'replan');
  assert.equal(confirmKick(SHOWS, kickAt, planned, { ...BW, fired: [kickKey('a-nov8', '2026-11-08', 'pf24')] }), 'replan');
});

test('CLI: sleep-plan and confirm print what the workflow reads', async () => {
  const { execFileSync } = await import('node:child_process');
  const { writeFileSync, mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const lib = new URL('../../scripts/lib/press-night-clock.js', import.meta.url).pathname;
  const run = (...a) => execFileSync('node', [lib, ...a], { encoding: 'utf8' }).trim();
  assert.equal(run('sleep-plan', '--kick-at=2026-11-03T03:00:00Z', '--now=2026-11-02T22:00:00Z'), '18000 kick');
  assert.equal(run('sleep-plan', '--kick-at=2026-11-09T03:00:00Z', '--now=2026-11-02T22:00:00Z'), '18000 rechain');
  assert.equal(run('sleep-plan', '--kick-at=2026-11-02T21:00:00Z', '--now=2026-11-02T22:00:00Z'), '0 kick');
  const f = join(mkdtempSync(join(tmpdir(), 'pnc-')), 'shows.json');
  writeFileSync(f, JSON.stringify(SHOWS));
  const line = run('next', `--shows-file=${f}`, '--now=2026-11-01T00:00:00Z', '--categories=broadway').split(' ');
  assert.equal(line[0], 'a-nov8');
  assert.equal(run('confirm', `--shows-file=${f}`, '--show=a-nov8', '--night=2026-11-08', `--now=${line[2]}`, `--kind=${line[4]}`, '--categories=broadway'), 'kick');
  assert.equal(run('confirm', `--shows-file=${f}`, '--show=a-nov8', '--night=2026-11-08', '--now=2026-11-01T00:00:00Z', `--kind=${line[4]}`, '--categories=broadway'), 'replan');
  // BRO-7779: the default plan is every lane market, so the Off-Broadway night comes first; and the action CLI.
  assert.equal(run('next', `--shows-file=${f}`, '--now=2026-11-01T00:00:00Z').split(' ')[0], 'ob-nov4');
  assert.equal(run('action', '--kind=tk', '--category=off-west-end'), 'orchestrator west-end 100 240');
  assert.equal(run('action', '--kind=ek', '--category=broadway', '--embargo-at=2026-11-09T03:00:00Z', '--now=2026-11-08T22:30:00Z'), 'orchestrator broadway 30 150');
  assert.equal(run('action', '--kind=ek', '--category=off-broadway'), 'orchestrator broadway 30 240');
  assert.equal(run('action', '--kind=pf3', '--category=broadway'), 'preflight - 30 240');
});

test('confirmKick: embargo moved earlier kicks at once; another show now first replans; past KICK_LATE replans', () => {
  const planned = { showId: 'a-nov8', night: '2026-11-08' };
  const now = T('2026-11-02T02:00:00Z');
  const earlier = SHOWS.map((x) => (x.id === 'a-nov8' ? { ...x, openingDate: '2026-11-01' } : x));
  const pf = (n) => ({ fired: [kickKey('a-nov8', n, 'pf24'), kickKey('a-nov8', n, 'pf3')] });
  assert.equal(confirmKick(earlier, now, { showId: 'a-nov8', night: '2026-11-01' }, pf('2026-11-01')), 'kick');
  assert.equal(confirmKick(earlier, now, planned), 'replan');
  const late = SHOWS.map((x) => (x.id === 'a-nov8' ? { ...x, openingDate: '2026-10-25' } : x));
  assert.equal(confirmKick(late, now, { showId: 'a-nov8', night: '2026-10-25' }, pf('2026-10-25')), 'replan');
});
test('workflow uses the CLI sleep plan, chunked sleeps and a bounded replan loop (BRO-6809)', async () => {
  const { readFileSync } = await import('node:fs');
  const y = readFileSync(new URL('../../.github/workflows/press-night-clock.yml', import.meta.url), 'utf8');
  assert.match(y, /press-night-clock\.js sleep-plan/);
  assert.match(y, /press-night-clock\.js confirm/);
  assert.match(y, /2700/);
  assert.match(y, /REPLANS/);
  assert.doesNotMatch(y, /-gt 18000/);
});

test('BRO-6858: a Broadway night plans preflights at -24h and -3h, each with its own key and late bound', () => {
  const ev = noSweep(planKicks(SHOWS, T('2026-11-07T12:00:00Z'))).filter((x) => x.showId === 'a-nov8');
  // BRO-7779: plus the early (ek, -4h30) and tail (tk, +1h50) orchestrator runs; BRO-8772: and the embargo shot (es1, -1 min).
  assert.deepEqual(ev.map((x) => [x.kind, new Date(x.kickAtMs).toISOString()]), [
    ['pf24', '2026-11-08T03:00:00.000Z'], ['ek', '2026-11-08T22:30:00.000Z'], ['pf3', '2026-11-09T00:00:00.000Z'],
    ['kick', '2026-11-09T01:00:00.000Z'], ['es1', '2026-11-09T02:59:00.000Z'], ['tk', '2026-11-09T04:50:00.000Z'],
  ]);
  // A fired preflight never suppresses the kick (the reviewer's blocker: one shared key would have).
  const fired = [kickKey('a-nov8', '2026-11-08', 'pf24'), kickKey('a-nov8', '2026-11-08', 'pf3'), kickKey('a-nov8', '2026-11-08', 'ek')];
  assert.equal(nextKick(SHOWS.slice(1, 2), T('2026-11-09T00:30:00Z'), { fired }).kind, 'kick');
  // A clock re-seeded at -2h does not run the stale -24h preflight, only the -3h one (still inside its bound).
  // ek is past its bound (-2h40) by then: the kick covers that stretch.
  const late = noSweep(planKicks(SHOWS.slice(1, 2), T('2026-11-09T01:00:00Z'))).map((x) => x.kind);
  assert.deepEqual(late, ['pf3', 'kick', 'es1', 'tk']);
  assert.deepEqual(noSweep(planKicks(SHOWS.slice(1, 2), T('2026-11-09T02:30:00Z'))).map((x) => x.kind), ['kick', 'es1', 'tk']);
  // BRO-7779: Off-Broadway gets the same night plan (it had the kick only).
  assert.deepEqual(noSweep(planKicks([show('ob', '2026-11-04', 'off-broadway')], T('2026-11-03T12:00:00Z'), { categories: ['off-broadway'] })).map((x) => x.kind),
    ['pf24', 'ek', 'pf3', 'kick', 'es1', 'tk']);
});

test('BRO-6858: confirmKick also matches the kind, so a woken preflight never fires the kick or the reverse', () => {
  const s = [show('w', '2026-11-08')];
  const fired = [kickKey('w', '2026-11-08', 'pf24'), kickKey('w', '2026-11-08', 'pf3')];
  const now = T('2026-11-09T01:00:00Z');
  assert.equal(confirmKick(s, now, { showId: 'w', night: '2026-11-08', kind: 'kick' }, { fired }), 'kick');
  assert.equal(confirmKick(s, now, { showId: 'w', night: '2026-11-08', kind: 'pf3' }, { fired }), 'replan');
  assert.equal(confirmKick(s, T('2026-11-09T00:00:00Z'), { showId: 'w', night: '2026-11-08', kind: 'pf3' }, { fired: [fired[0], kickKey('w', '2026-11-08', 'ek')] }), 'kick');
  // BRO-7779: an unfired ek still inside its bound comes first, so a woken pf3 replans (the loop fires ek, then pf3).
  assert.equal(confirmKick(s, T('2026-11-09T00:00:00Z'), { showId: 'w', night: '2026-11-08', kind: 'pf3' }, { fired: fired.slice(0, 1) }), 'replan');
  const moved = [show('w', '2026-11-08', 'broadway', { reviewEmbargoAt: '2026-11-09T04:00:00Z' })];
  assert.equal(confirmKick(moved, now, { showId: 'w', night: '2026-11-08', kind: 'kick' }, { fired }), 'replan');
});
