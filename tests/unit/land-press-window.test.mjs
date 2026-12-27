// BRO-8903: hold non-urgent code landings during a Broadway press-night window. Requires the real modules (CLAUDE.md rule 15).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { realNowMs } from '../helpers/clock-shift.mjs';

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
    { commitMessages: ['fix(lane): TB index deferrals not source failures (BRO-8876)'], changedFiles: ['scripts/lib/browserbase-caps.js', 'scripts/lib/foo.js'] },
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
    `ggg refs/land-hold/${'105'}-${now - 7 * H}`,
    'eee refs/land-hold/garbage',
    'fff refs/land-mutex/lock',
  ].join('\n'));
  assert.equal(refs.length, 5);
  assert.equal(holdRefName('101', now + H), `refs/land-hold/101-${now + H}`);
  const st = holdState(refs, now);
  assert.equal(st.active, true);
  assert.deepEqual(sweepShouldSkip('101', st), { skip: true, untilMs: now + H });
  assert.equal(sweepShouldSkip('102', st).skip, false, 'a hold past its end is released');
  assert.deepEqual([...st.draining].sort(), ['102', '103'], 'only runs whose hold ended within the drain window are paced');
  assert.deepEqual(st.stuck.map((r) => r.runId).sort(), ['104', '105'], 'past drain + grace = stuck candidate (the sweep alerts only if the run is still parked)');
  assert.deepEqual(st.prune.map((r) => r.runId), ['105'], 'old refs are pruned by the Land admit step');
  assert.equal(holdState([], now).active, false);
});

test('emergency release: anything but enforce means no holds are in force (the sweep resumes everything)', () => {
  const now = 1_800_000_000_000;
  const refs = parseHoldRefs(`a refs/land-hold/9-${now + H}\nb refs/land-hold/10-${now - 5 * H}`);
  for (const mode of ['off', '0', 'false', 'disabled', '', undefined, 'advisory']) {
    const st = holdState(refs, now, { mode });
    assert.equal(st.active, false, `mode ${mode}`);
    assert.equal(sweepShouldSkip('9', st).skip, false, `mode ${mode}`);
    assert.equal(st.draining.size, 0);
    assert.equal(st.stuck.length, 0);
  }
  assert.equal(holdState(refs, now, { mode: 'enforce' }).active, true);
  assert.equal(holdState(refs, now, { mode: 'true' }).active, true);
});

test('timing margins: a hold plus the stuck grace stays inside the sweep 24h window', () => {
  const { MAX_AGE_HOURS } = require('../../scripts/lib/land-queue-backoff.js');
  assert.ok(hold.MAX_HOLD_MS + hold.STUCK_GRACE_MS < MAX_AGE_HOURS * H, 'a stuck hold must still be inside the sweep listing window');
  assert.ok(hold.PRUNE_AGE_MS > hold.STUCK_GRACE_MS, 'a stuck ref is alerted before it is pruned');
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

// ---- workflow-shape audit: land.yml and the sweep actually call the decision ----
const landYml = fs.readFileSync(new URL('../../.github/workflows/land.yml', import.meta.url), 'utf8');
const sweepSrc = fs.readFileSync(new URL('../../scripts/land-retry-cancelled.js', import.meta.url), 'utf8');

test('land.yml: the checks job calls the decision, advisory (continue-on-error), and exposes its outputs', () => {
  const i = landYml.indexOf('name: Press-window landing hold (advisory)');
  assert.ok(i > 0, 'press-window step present');
  const block = landYml.slice(i, landYml.indexOf('- name: Generate gitignored manifests'));
  assert.match(block, /continue-on-error: true/);
  assert.match(block, /node scripts\/land-press-window-check\.js .*--github/);
  assert.match(block, /LAND_PRESS_HOLD: \$\{\{ vars\.LAND_PRESS_HOLD \}\}/);
  assert.match(landYml, /press_hold: \$\{\{ steps\.presshold\.outputs\.hold \}\}/);
  assert.match(landYml, /press_hold_until_ms: \$\{\{ steps\.presshold\.outputs\.until_ms \}\}/);
});

test('land.yml: the admit step parks for the hold, fail-open, expiring, never for main-red, enforce only', () => {
  const block = admitBlock();
  assert.match(block, /PRESS_HOLD: \$\{\{ needs\.checks\.outputs\.press_hold \}\}/);
  assert.match(block, /-lt "\$\{PRESS_HOLD_UNTIL_MS:-0\}"/, 'a hold expires: now is compared to the end on every attempt');
  assert.match(block, /land\/\*main-red\*\|land\/opening-night-fix-\*\|land\/plan-only-\*\|land\/pending-fix-\*\) PRESS_HOLD=false/);
  assert.match(block, /enforce\|1\|true\) ;; \*\) PRESS_HOLD=false/, 'only enforce parks: off and advisory (a mid-run flip) both land');
  assert.match(block, /git\/refs" -f ref="\$hold_ref" -f sha="\$GITHUB_SHA"/, 'no checkout in this step: the hold ref is written through the API');
  assert.match(block, /proceeding \(not holding\)/, 'fail open');
  assert.match(block, /gh api --paginate .*matching-refs\/land-hold/, 'the ref listing is paginated');
  assert.ok(block.indexOf('hold_ref=') < block.indexOf('cap="${LAND_MUTEX_PARK_DEPTH'), 'the hold runs before the mutex park logic');
  assert.match(block, /-gt 21600000/, 'old hold refs are pruned by this job (contents: write)');
});

test('the sweep: holds read once, held runs dropped BEFORE the 40 cap, off releases, unreadable waits, drain is scoped', () => {
  assert.match(sweepSrc, /require\('\.\/lib\/land-press-window'\)/);
  assert.ok(sweepSrc.indexOf('sweepShouldSkip(r.id, hold)') < sweepSrc.indexOf('decideSweep({ cancelledRuns: sweepRuns'), 'held runs leave the list before decideSweep caps it');
  assert.match(sweepSrc, /mode: process\.env\.LAND_PRESS_HOLD/);
  assert.match(sweepSrc, /hold\.draining\.has\(String\(run\.id\)\) && drained >= 1/);
  assert.match(sweepSrc, /for \(const x of hold\.stuck\)/, 'stuck alerts do not depend on candidate eligibility');
  assert.match(sweepSrc, /holds unreadable; not resumed this sweep/);
  assert.doesNotMatch(sweepSrc, /push[^\n]*--delete|-X DELETE|DELETE/, 'the sweep has contents: read only and must not delete refs');
  const sweepYml = fs.readFileSync(new URL('../../.github/workflows/land-retry-cancelled.yml', import.meta.url), 'utf8');
  assert.match(sweepYml, /LAND_PRESS_HOLD: \$\{\{ vars\.LAND_PRESS_HOLD \}\}/, 'the sweep sees the same kill switch');
});

// ---- behaviour: run the REAL admit-step bash with a stub gh ----
function admitBlock() {
  const i = landYml.indexOf('name: Admit to the landing queue');
  return landYml.slice(i, landYml.indexOf('- name: Checkout main', i));
}
async function runAdmit({ env, refs = [], cancelOk = true, createFails = false }) {
  const { spawnSync } = await import('node:child_process');
  const dir = fs.mkdtempSync(`${process.env.TMPDIR || '/tmp'}/admit-`);
  const log = `${dir}/calls.log`;
  const bin = `${dir}/bin`; fs.mkdirSync(bin);
  fs.writeFileSync(`${bin}/gh`, `#!/bin/bash
echo "$*" >> "${log}"
case "$*" in
  *matching-refs*) printf '%s\\n' ${refs.map((r) => `"${r}"`).join(' ')} ;;
  *"-X POST"*git/refs*) ${createFails ? 'echo boom >&2; exit 1' : 'exit 0'} ;;
  *"-X POST"*cancel*) ${cancelOk ? 'exit 0' : 'exit 1'} ;;
  *) exit 0 ;;
esac
`, { mode: 0o755 });
  fs.writeFileSync(`${bin}/sleep`, '#!/bin/bash\nexit 0\n', { mode: 0o755 });
  // Extract the run: script of the step, up to the mutex-park logic that follows the hold block.
  const block = admitBlock();
  const runAt = block.indexOf('run: |');
  const body = block.slice(runAt + 'run: |'.length).split('\n').map((l) => l.replace(/^ {10}/, '')).join('\n');
  const script = body.slice(0, body.indexOf('cap="${LAND_MUTEX_PARK_DEPTH'));
  fs.writeFileSync(`${dir}/step.sh`, `set -e\n${script}\necho DONE\n`);
  const r = spawnSync('bash', [`${dir}/step.sh`], { encoding: 'utf8', env: { PATH: `${bin}:${process.env.PATH}`, GITHUB_RUN_ID: '500', GITHUB_REPOSITORY: 'o/r', GITHUB_SHA: 'abc', RUNNER_TEMP: dir, BRANCH: 'land/x', ...env } });
  const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [];
  fs.rmSync(dir, { recursive: true, force: true });
  return { r, calls };
}
const nowMs = () => realNowMs(); // the admit step runs in bash, on the real clock
const created = (calls) => calls.filter((c) => c.includes('-X POST') && c.includes('git/refs'));
const deleted = (calls) => calls.filter((c) => c.includes('-X DELETE')).map((c) => c.split('git/')[1]);
const cancelled = (calls) => calls.some((c) => c.includes('/cancel'));

test('behaviour: enforce + hold in force parks (ref written, run cancelled)', async () => {
  const until = nowMs() + 2 * H;
  const { r, calls } = await runAdmit({ env: { PRESS_HOLD: 'true', PRESS_HOLD_UNTIL_MS: String(until), LAND_PRESS_HOLD: 'enforce' } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(created(calls).length, 1);
  assert.ok(created(calls)[0].includes(`land-hold/500-${until}`));
  assert.ok(cancelled(calls));
});

test('behaviour: advisory, off, unset, expired, main-red and urgent-by-output never park', async () => {
  const live = String(nowMs() + 2 * H);
  const cases = [
    { LAND_PRESS_HOLD: 'advisory', PRESS_HOLD: 'true', PRESS_HOLD_UNTIL_MS: live },
    { LAND_PRESS_HOLD: 'off', PRESS_HOLD: 'true', PRESS_HOLD_UNTIL_MS: live },
    { LAND_PRESS_HOLD: '', PRESS_HOLD: 'true', PRESS_HOLD_UNTIL_MS: live },
    { LAND_PRESS_HOLD: 'enforce', PRESS_HOLD: 'true', PRESS_HOLD_UNTIL_MS: String(nowMs() - 1000) },
    { LAND_PRESS_HOLD: 'enforce', PRESS_HOLD: 'true', PRESS_HOLD_UNTIL_MS: live, BRANCH: 'land/bro-1-main-red' },
    { LAND_PRESS_HOLD: 'enforce', PRESS_HOLD: 'false', PRESS_HOLD_UNTIL_MS: '' },
    { LAND_PRESS_HOLD: 'enforce', PRESS_HOLD: 'true', PRESS_HOLD_UNTIL_MS: 'garbage' },
  ];
  for (const env of cases) {
    const { r, calls } = await runAdmit({ env });
    assert.equal(r.status, 0, `${JSON.stringify(env)} ${r.stderr}`);
    assert.equal(created(calls).length, 0, JSON.stringify(env));
    assert.equal(cancelled(calls), false, JSON.stringify(env));
  }
});

test('behaviour: fail open when the hold ref cannot be written or the cancel fails', async () => {
  const until = String(nowMs() + 2 * H);
  const env = { PRESS_HOLD: 'true', PRESS_HOLD_UNTIL_MS: until, LAND_PRESS_HOLD: 'enforce' };
  const a = await runAdmit({ env, createFails: true });
  assert.equal(a.r.status, 0); assert.equal(cancelled(a.calls), false, 'no ref written, so no cancel');
  const b = await runAdmit({ env, cancelOk: false });
  assert.equal(b.r.status, 0);
  assert.ok(deleted(b.calls).some((d) => d.includes(`land-hold/500-${until}`)), 'a failed cancel removes the ref it just wrote');
});

test('behaviour: a resumed run deletes its own stale refs when landing, keeps the new one when re-parking, prunes old ones', async () => {
  const t = nowMs();
  const ownOld = `refs/land-hold/500-${t - 1000}`;
  const stale = `refs/land-hold/77-${t - 7 * H}`;
  const other = `refs/land-hold/78-${t + H}`;
  // Landing (hold expired): own ref deleted, stale pruned, another run's live hold untouched.
  const land = await runAdmit({ env: { PRESS_HOLD: 'true', PRESS_HOLD_UNTIL_MS: String(t - 1000), LAND_PRESS_HOLD: 'enforce' }, refs: [ownOld, stale, other] });
  assert.deepEqual(deleted(land.calls).sort(), [ownOld, stale].sort());
  // Re-parking for a later end: the new ref is written FIRST, then the old own ref goes; the new one is never deleted before the cancel.
  const until = t + 3 * H;
  const re = await runAdmit({ env: { PRESS_HOLD: 'true', PRESS_HOLD_UNTIL_MS: String(until), LAND_PRESS_HOLD: 'enforce' }, refs: [ownOld, `refs/land-hold/500-${until}`, other] });
  const idxCreate = re.calls.findIndex((c) => c.includes('-X POST') && c.includes('git/refs'));
  const idxDelOld = re.calls.findIndex((c) => c.includes('-X DELETE') && c.includes(ownOld));
  assert.ok(idxCreate >= 0 && idxDelOld > idxCreate, 'write the new ref before removing the old one (no gap for the sweep)');
  assert.ok(re.calls.findIndex((c) => c.includes('/cancel')) > idxDelOld);
});
