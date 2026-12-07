// BRO-8903: hold non-urgent code landings during a Broadway press-night window. Requires the real modules (CLAUDE.md rule 15).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const hold = require('../../scripts/lib/land-press-window.js');
const clock = require('../../scripts/lib/press-night-clock.js');
const { defaultEmbargoAt } = require('../../scripts/lib/press-night-record.js');
const { decideLandHold, holdState, parseHoldRefs, holdRefName, sweepShouldSkip } = hold;

const H = 3600000;
const bw = (id, openingDate, extra = {}) => ({ id, category: 'broadway', openingDate, ...extra });
const ob = (id, openingDate) => ({ id, category: 'off-broadway', openingDate });
const emb = (s) => Date.parse(defaultEmbargoAt(s));
const show = bw('galileo-2026', '2026-12-06', { reviewEmbargoAt: '2026-12-07T04:30:00Z' });
const E = emb(show);
const code = ['scripts/lib/foo.js'];
const run = (o = {}) => decideLandHold({ shows: [show], nowMs: E, branch: 'land/x', changedFiles: code, commitMessages: ['feat: x'], mode: 'enforce', ...o });

test('uses the shared protect window, no offset of its own', () => {
  assert.equal(hold.HOLD_WINDOW, 'protect');
  const src = fs.readFileSync(new URL('../../scripts/lib/land-press-window.js', import.meta.url), 'utf8');
  assert.match(src, /pressNightWindow\(shows, nowMs, \{ window: HOLD_WINDOW/);
  assert.doesNotMatch(src, /embargo\w*\s*[-+]\s*\d+\s*\*\s*3600000/i);
  const edge = clock.WINDOWS.protect;
  assert.equal(run({ nowMs: E - edge.beforeMin * 60000 }).status, 'hold');
  assert.equal(run({ nowMs: E - edge.beforeMin * 60000 - 1 }).status, 'allow');
  assert.equal(run({ nowMs: E + edge.afterMin * 60000 }).status, 'hold');
  assert.equal(run({ nowMs: E + edge.afterMin * 60000 + 1 }).status, 'allow');
});

test('in window + no bypass = hold (enforce), until the window end', () => {
  const r = run({ nowMs: E });
  assert.equal(r.status, 'hold');
  assert.equal(r.hold, true);
  assert.equal(r.untilMs, E + clock.WINDOWS.protect.afterMin * 60000);
});

test('advisory (the default) reports a would-hold and holds nothing', () => {
  for (const mode of [undefined, 'advisory', 'garbage']) {
    const r = run({ nowMs: E, mode });
    assert.equal(r.status, 'hold');
    assert.equal(r.wouldHold, true);
    assert.equal(r.hold, false);
  }
  assert.equal(run({ nowMs: E, mode: 'off' }).status, 'off');
  assert.equal(run({ nowMs: E, mode: 'off' }).hold, false);
});

test('out of window = land', () => {
  const r = run({ nowMs: E - 4 * H });
  assert.equal(r.status, 'allow');
  assert.equal(r.hold, false);
  assert.equal(run({ nowMs: E + 7 * H }).status, 'allow');
});

test('unknown calendar: fail safe for Broadway, but the hold expires', () => {
  const r = run({ shows: null, nowMs: E });
  assert.equal(r.status, 'unknown-hold');
  assert.equal(r.hold, true);
  assert.equal(r.untilMs, E + hold.UNKNOWN_HOLD_MS);
  assert.ok(hold.UNKNOWN_HOLD_MS <= 2 * H, 'an unreadable calendar never holds for long');
  const noEmbargo = run({ shows: [{ id: 'x', category: 'broadway', openingDate: 'garbage' }], nowMs: E });
  assert.equal(noEmbargo.status, 'unknown-hold');
});

test('overlapping nights extend the hold instead of failing', () => {
  const a = bw('a-2026', '2026-12-06', { reviewEmbargoAt: '2026-12-07T04:30:00Z' });
  const b = bw('b-2026', '2026-12-07', { reviewEmbargoAt: '2026-12-08T04:30:00Z' });
  const r = run({ shows: [a, b], nowMs: E });
  assert.equal(r.status, 'hold');
  assert.ok(r.untilMs >= emb(a) + 6 * H);
  assert.ok(r.untilMs <= E + hold.MAX_HOLD_MS, 'a hold never exceeds MAX_HOLD');
});

test('a hold is always bounded by MAX_HOLD', () => {
  const r = run({ nowMs: E });
  assert.ok(r.untilMs - E <= hold.MAX_HOLD_MS);
  assert.ok(hold.MAX_HOLD_MS < 12 * H);
});

test('Off-Broadway only: no hold (Off-Broadway opens nearly nightly)', () => {
  const r = run({ shows: [ob('o-2026', '2026-12-06')], nowMs: E });
  assert.equal(r.status, 'allow');
});

test('urgent landings are never held (every urgent kind, at every instant)', () => {
  const urgents = [
    { commitMessages: ['fix\nPRESS-WINDOW-BYPASS: scoring outage on press night'] },
    { commitMessages: ['fix\nLANE-FREEZE-BYPASS: lane fix during the freeze'] },
    { branch: 'land/main-red-fix' },
    { branch: 'land/go-live-now-1' },
    { changedFiles: ['data/shows.json', 'memory/x.md'] },
    { changedFiles: ['scripts/lib/opening-night-lane/x.js', 'tests/unit/press-night-clock.test.mjs'] },
  ];
  for (const u of urgents) {
    for (const off of [-4, -2, 0, 3, 7]) {
      const r = run({ nowMs: E + off * H, ...u });
      assert.equal(r.hold, false, `${JSON.stringify(u)} at ${off}h`);
      assert.equal(r.status, 'allow');
    }
  }
  assert.equal(run({ nowMs: E, commitMessages: ['x\nPRESS-WINDOW-BYPASS: x'] }).hold, true, 'a short reason does not bypass');
  assert.equal(run({ nowMs: E, commitMessages: ['> PRESS-WINDOW-BYPASS: quoted revert body text here'] }).hold, true, 'a quoted line does not bypass');
  assert.equal(run({ nowMs: E, commitMessages: ['x\nPRESS-WINDOW-BYPASS:    ...............'] }).hold, true, 'a reason needs words');
  assert.equal(run({ nowMs: E, changedFiles: ['data/x.json', 'scripts/lib/foo.js'] }).hold, true, 'a mixed diff with code is held');
});

test('bad input never holds: invalid now, off mode', () => {
  assert.equal(run({ nowMs: NaN }).hold, false);
});

test('inert sample stays in step with land-branch INERT_FOR_VERIFICATION_RE', () => {
  const src = fs.readFileSync(new URL('../../scripts/lib/land-branch.js', import.meta.url), 'utf8');
  const m = /const INERT_FOR_VERIFICATION_RE = (\/.*\/);/.exec(src);
  assert.ok(m, 'land-branch.js INERT_FOR_VERIFICATION_RE found');
  assert.equal(hold.INERT_RE.source, new RegExp(m[1].slice(1, -1)).source);
});

test('hold refs: round trip, release, drain, stuck, prune', () => {
  const now = 1_800_000_000_000;
  const refs = parseHoldRefs([
    `aaa refs/land-hold/${'101'}-${now + H}`,
    `bbb refs/land-hold/${'102'}-${now - 30 * 60000}`,
    `ccc refs/land-hold/${'103'}-${now - 2 * H}`,
    `ddd refs/land-hold/${'104'}-${now - 5 * H}`,
    'eee refs/land-hold/garbage',
    'fff refs/land-mutex/lock',
  ].join('\n'));
  assert.equal(refs.length, 4);
  assert.equal(holdRefName('101', now + H), `refs/land-hold/101-${now + H}`);
  const st = holdState(refs, now);
  assert.equal(st.active, true);
  assert.deepEqual(sweepShouldSkip('101', st), { skip: true, untilMs: now + H });
  assert.equal(sweepShouldSkip('102', st).skip, false, 'a hold past its end is released');
  assert.equal(st.draining, true);
  assert.deepEqual(st.stuck.map((r) => r.runId).sort(), ['103', '104'], 'past the grace and still listed = stuck');
  assert.deepEqual(st.prune.map((r) => r.runId), ['104'], 'old refs are pruned');
  assert.equal(holdState([], now).active, false);
});

test('a hold always expires: a ref far in the past never skips a run', () => {
  const now = 1_800_000_000_000;
  const st = holdState(parseHoldRefs(`a refs/land-hold/9-${now - 20 * H}`), now);
  assert.equal(sweepShouldSkip('9', st).skip, false);
});

test('CLI replays real inputs without mutating (dry run)', async () => {
  const { execFileSync } = await import('node:child_process');
  const f = new URL('../../scripts/land-press-window-check.js', import.meta.url).pathname;
  const tmp = `${process.env.TMPDIR || '/tmp'}/land-hold-shows-${process.pid}.json`;
  fs.writeFileSync(tmp, JSON.stringify([show]));
  try {
    const out = (now, extra = []) => JSON.parse(execFileSync('node', [f, '--shows', tmp, '--now', new Date(now).toISOString(), '--mode', 'enforce', '--branch', 'land/x', '--files', 'scripts/lib/a.js', ...extra], { encoding: 'utf8' }).split('\n')[0]);
    assert.equal(out(E).status, 'hold');
    assert.equal(out(E).hold, true);
    assert.equal(out(E + 7 * H).status, 'allow');
    assert.equal(out(E, ['--message', 'x\nPRESS-WINDOW-BYPASS: owner asked for it ASAP']).status, 'allow');
  } finally { fs.rmSync(tmp, { force: true }); }
});
