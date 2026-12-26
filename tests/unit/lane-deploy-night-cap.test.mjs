// BRO-8908 class guard: lane deploy dispatches are capped per NIGHT across shows, not only per show. Every show's lane runs
// in its own process, so the per-show MAX_OPEN could not stop five shows from each opening three builds (20 deploy runs at
// once on 2026-12-07, starving the ~40 hosted-runner slots). Real createDeployPort and ghInFlightCounter; the dispatcher
// and the gh call are stubs, so nothing here starts a deploy or touches the API.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const dp = require('../../scripts/lib/opening-night-lane/deploy-port.js');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const U = (n) => `https://example.com/review-${n}`;
const doc = (...ns) => ({ rv: ns.map((n) => ({ u: U(n) })) });

function mk({ inFlightValue, ...extra } = {}) {
  let t = 0; const calls = []; let counter = inFlightValue; let reads = 0;
  const port = dp.createDeployPort({
    show: 'test-show-2026', night: '2026-12-07', now: () => t, log: () => {},
    dispatch: async () => { calls.push(t); return { ok: true }; },
    page: async () => {},
    inFlight: async () => { reads += 1; return typeof counter === 'function' ? counter() : counter; },
    ...extra,
  });
  return { port, calls, reads: () => reads, tick: (ms) => { t += ms; }, set: (v) => { counter = v; } };
}

test('the cap is 6 across the night, and per-show MAX_OPEN is unchanged', () => {
  assert.equal(dp.NIGHT_MAX_OPEN, 6);
  assert.equal(dp.MAX_OPEN, 3);
});

test('at the night cap a batch is queued, not dispatched, and ships on the trail once builds drain', async () => {
  const m = mk({ inFlightValue: dp.NIGHT_MAX_OPEN });
  assert.deepEqual(m.port.deploy({ expectedUrls: [U(1)] }), { dispatched: true }, 'the slot opens, the cap check runs inside it');
  await m.port.idle();
  assert.equal(m.calls.length, 0, 'no gh dispatch while the night is at the cap');
  assert.equal(m.port.isOpen(), false, 'the held slot is released');
  // other shows' builds finish: next poll after the recheck delay dispatches the queued URL
  m.set(dp.NIGHT_MAX_OPEN - 1); m.tick(dp.NIGHT_RECHECK_MS + 1);
  m.port.observe(doc());
  await m.port.idle();
  assert.equal(m.calls.length, 1, 'the queued batch went out once the night had room');
});

test('below the cap it dispatches as before', async () => {
  const m = mk({ inFlightValue: dp.NIGHT_MAX_OPEN - 1 });
  m.port.deploy({ expectedUrls: [U(1)] }); await m.port.idle();
  assert.equal(m.calls.length, 1);
});

test('a held batch does not spend the per-URL dispatch cap, and a held show reads the API at most once per recheck window', async () => {
  const m = mk({ inFlightValue: 99 });
  m.port.deploy({ expectedUrls: [U(1)] }); await m.port.idle();
  for (let i = 0; i < 20; i += 1) { m.tick(1000); m.port.observe(doc()); await m.port.idle(); } // 20 s of polling
  assert.equal(m.reads(), 1, 'polling inside the recheck window makes no extra API call');
  m.set(0); m.tick(dp.NIGHT_RECHECK_MS);
  m.port.observe(doc()); await m.port.idle();
  assert.equal(m.calls.length, 1, 'MAX_DISPATCHES_PER_URL was not used up by the held attempts');
});

test('a batch arriving while the cap check is in progress rides it, and is queued with it when held', async () => {
  const m = mk({ inFlightValue: 99 });
  m.port.deploy({ expectedUrls: [U(1)] });
  assert.equal(m.port.deploy({ expectedUrls: [U(2)] }).coalesced, true);
  await m.port.idle();
  m.set(0); m.tick(dp.NIGHT_RECHECK_MS + 1); m.port.observe(doc()); await m.port.idle();
  assert.equal(m.calls.length, 1, 'one trailing dispatch carries both URLs');
});

test('fail-open: an unreadable count (null or throw) dispatches anyway', async () => {
  for (const v of [null, () => { throw new Error('rate limited'); }, undefined]) {
    const m = mk({ inFlightValue: v });
    m.port.deploy({ expectedUrls: [U(1)] }); await m.port.idle();
    assert.equal(m.calls.length, 1, `inFlight=${String(v)} must not strand the review`);
  }
});

test('without an inFlight counter (unit tests, local runs) nothing changes', async () => {
  const m = mk({ inFlight: null });
  m.port.deploy({ expectedUrls: [U(1)] }); await m.port.idle();
  assert.equal(m.calls.length, 1);
});

test('ghInFlightCounter sums queued and in_progress lane runs from one filtered API call each, and fails open', async () => {
  const seen = [];
  const exec = (cmd, args) => { seen.push(args.join(' ')); return args.join(' ').includes('status=queued') ? '2\n' : '3\n'; };
  assert.equal(await dp.ghInFlightCounter({ exec, repo: 'o/r' })(), 5);
  assert.equal(seen.length, 2);
  assert.ok(seen.every((a) => a.includes('actions/workflows/vercel-deploy.yml/runs') && a.includes(dp.LANE_RUN_TITLE_MARK)));
  assert.equal(await dp.ghInFlightCounter({ exec: () => { throw new Error('403'); }, repo: 'o/r' })(), null);
  assert.equal(await dp.ghInFlightCounter({ exec, repo: '' })(), null, 'no repo (local run): no count');
  assert.equal(await dp.ghInFlightCounter({ exec: () => 'garbage', repo: 'o/r' })(), null);
});

test('ghInFlightCounter ignores ghost runs older than an hour (created_at cutoff in the filter)', async () => {
  const seen = [];
  const NOW = Date.parse('2027-01-08T03:30:00Z');
  const exec = (cmd, args) => { seen.push(args.join(' ')); return '0\n'; };
  await dp.ghInFlightCounter({ exec, repo: 'o/r', now: () => NOW })();
  const cutoff = new Date(NOW - dp.IN_FLIGHT_MAX_AGE_MS).toISOString();
  assert.equal(cutoff, '2027-01-08T02:30:00.000Z');
  assert.ok(seen.every((a) => a.includes(`(.created_at // "") >= "${cutoff}"`)), 'both calls filter on the cutoff');
  // Run the exact filter the counter sends through the real jq binary on API-shaped runs (gh's --jq is the same language).
  const filter = seen[0].slice(seen[0].indexOf('--jq ') + 5);
  const runs = { workflow_runs: [
    { display_title: `Deploy to Vercel (${dp.LANE_RUN_TITLE_MARK} galileo-2026)`, created_at: '2027-01-08T03:10:00Z' }, // fresh lane: counts
    { display_title: `Deploy to Vercel (${dp.LANE_RUN_TITLE_MARK} galileo-2026)`, created_at: '2027-01-07T19:16:01Z' }, // 8h ghost
    { display_title: 'Deploy to Vercel', created_at: '2027-01-08T03:10:00Z' }, // fresh, not a lane run
    { display_title: `Deploy to Vercel (${dp.LANE_RUN_TITLE_MARK} x)`, created_at: null }, // no timestamp
    { display_title: `Deploy to Vercel (${dp.LANE_RUN_TITLE_MARK} x)`, created_at: '2027-01-08T02:30:00Z' }, // on the cutoff second: counts
  ] };
  let jq;
  try { jq = execFileSync('jq', [filter], { input: JSON.stringify(runs), encoding: 'utf8' }); } catch (e) {
    if (e.code === 'ENOENT') return; // no jq binary on this machine: the string assertions above still hold
    throw e;
  }
  assert.equal(jq.trim(), '2');
});

test('the workflow run-name carries the lane marker the counter filters on, and pre-warm titles still match', () => {
  const y = fs.readFileSync(path.join(ROOT, '.github/workflows/vercel-deploy.yml'), 'utf8');
  const m = y.match(/^run-name: (.*)$/m);
  assert.ok(m, 'run-name present');
  assert.ok(m[1].includes(`Deploy to Vercel (${dp.LANE_RUN_TITLE_MARK})`), 'lane runs are titled with the counter mark');
  assert.ok(m[1].includes("format('Deploy to Vercel (pre-warm for run {0})'"), 'the pre-warm title rebuild-fast finds is unchanged');
  assert.ok(m[1].indexOf('pre-warm') < m[1].indexOf(dp.LANE_RUN_TITLE_MARK), 'pre-warm is checked first');
});

test('real-ports wires the counter only for the real gh dispatcher', () => {
  const s = fs.readFileSync(path.join(ROOT, 'scripts/lib/opening-night-lane/real-ports.js'), 'utf8');
  assert.match(s, /const inFlight = dispatcher && !dispatchDeploy/);
  assert.match(s, /createDeployPort\(\{[^}]*inFlight[^}]*\}\)/);
});

test('a hold is bounded: a review held past NIGHT_MAX_HOLD_MS dispatches even while the night stays full', async () => {
  const m = mk({ inFlightValue: 99 });
  m.port.deploy({ expectedUrls: [U(1)] }); await m.port.idle();
  assert.equal(m.calls.length, 0, 'held at first');
  for (let i = 0; i < 20; i += 1) { m.tick(dp.NIGHT_RECHECK_MS + 1); m.port.observe(doc()); await m.port.idle(); }
  assert.equal(m.calls.length, 1, '20 rechecks of a permanently full night (about 20 min) must still ship the review');
});

test('the bound is per hold: after a bounded dispatch a later full night holds again', async () => {
  const m = mk({ inFlightValue: 99 });
  m.port.deploy({ expectedUrls: [U(1)] }); await m.port.idle();
  for (let i = 0; i < 20; i += 1) { m.tick(dp.NIGHT_RECHECK_MS + 1); m.port.observe(doc()); await m.port.idle(); }
  assert.equal(m.calls.length, 1);
  m.port.deploy({ expectedUrls: [U(2)] }); await m.port.idle();
  assert.equal(m.calls.length, 1, 'a fresh batch on a still-full night is held again, not waved through');
});

test('kill switch: only the exact string 0 turns the night cap off, and the workflow passes the repo variable through', () => {
  assert.equal(dp.nightCapEnabled({}), true, 'unset = on');
  assert.equal(dp.nightCapEnabled({ OPENING_NIGHT_LANE_NIGHT_CAP: '' }), true, 'an unset repo variable renders as empty = on');
  assert.equal(dp.nightCapEnabled({ OPENING_NIGHT_LANE_NIGHT_CAP: '0' }), false, '0 = off');
  assert.equal(dp.nightCapEnabled({ OPENING_NIGHT_LANE_NIGHT_CAP: '1' }), true);
  const yaml = require('js-yaml');
  const wf = yaml.load(fs.readFileSync(path.join(ROOT, '.github/workflows/opening-night-lane-live.yml'), 'utf8'));
  const envs = Object.values(wf.jobs).map((j) => j.env || {});
  assert.ok(envs.some((e) => e.OPENING_NIGHT_LANE_NIGHT_CAP === '${{ vars.OPENING_NIGHT_LANE_NIGHT_CAP }}'), 'the lane job env passes the repo variable');
});
