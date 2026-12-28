// BRO-9013: a pending lane write that GitHub replaces in publish-show-refresh.yml's one-pending concurrency group is
// carried by the next run, so its show is published within one run cycle, not by the lane's 15-minute watchdog.
//
// The simulator models GitHub's group (one running run, one pending; a newer pending run cancels the older one before
// it starts), names each run with the workflow's real run-name expression, and executes the workflow's real Publish
// step bash, with a stub `gh` answering from the simulated run list and a stub `npx` recording what each publish call
// would publish. Remove the carry (lane-carry.js or its call in the step) and the first show is lost: the tests fail.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { realNowMs } from '../helpers/clock-shift.mjs';

const require = createRequire(import.meta.url);
const yaml = require('js-yaml');
const carry = require('../../scripts/lib/show-refresh/lane-carry.js');
const publish = require('../../scripts/lib/opening-night-lane/publish.js');
const { createStoreRefreshPort } = require('../../scripts/lib/opening-night-lane/store-refresh-port.js');

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const wf = yaml.load(fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'publish-show-refresh.yml'), 'utf8'));
const step = wf.jobs.publish.steps.find((s) => s.name === 'Publish');
const strip = (e) => String(e).replace(/^\$\{\{\s*|\s*\}\}$/g, '');
const format = (f, ...a) => f.replace(/\{(\d+)\}/g, (_, i) => String(a[Number(i)]));
const evalExpr = (expr, { event, inputs = {}, vars = {}, runId = 1 }) => new Function('github', 'inputs', 'vars', 'format', `return (${strip(expr)});`)(
  { event_name: event, run_id: runId, event: { workflow_run: { name: '' } } },
  { write: inputs.write ?? null, redispatched: inputs.redispatched ?? null, source: inputs.source ?? '', shows: inputs.shows ?? '' },
  vars, format);

/** GitHub's concurrency group with cancel-in-progress false: one running, one pending; a newer pending cancels the older. */
function makeGroup() {
  const runs = [];
  let running = null;
  let pending = null;
  let id = 100;
  let clock = realNowMs() - 5 * 60 * 1000; // the CLI runs in a child process on the real clock
  return {
    runs,
    now: () => clock,
    tick: (ms) => { clock += ms; },
    dispatch(event, inputs = {}) {
      const run = { id: ++id, event, inputs, created_at: new Date(clock).toISOString(), status: 'queued', conclusion: null };
      run.display_title = evalExpr(wf['run-name'], { event, inputs, runId: run.id });
      runs.push(run);
      if (!running) { running = run; run.status = 'in_progress'; } else {
        if (pending) { pending.status = 'completed'; pending.conclusion = 'cancelled'; pending.updated_at = new Date(clock).toISOString(); }
        pending = run;
      }
      return run;
    },
    /** Finish the running run (executing it through `exec`), then start the pending one. */
    finish(exec) {
      const r = running;
      if (!r) return null;
      r.result = exec(r);
      r.status = 'completed'; r.conclusion = 'success';
      running = pending; pending = null;
      if (running) running.status = 'in_progress';
      return r;
    },
    get running() { return running; },
    get pending() { return pending; },
  };
}

/** Run the workflow's real Publish step for `run`; returns the publish calls the stub npx saw. */
function execStep(group, run, { writesVar = '' } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-repl-'));
  try {
    fs.writeFileSync(path.join(tmp, 'runs.json'), JSON.stringify(group.runs.filter((r) => r.conclusion === 'cancelled').map(({ id, display_title, conclusion, created_at, updated_at }) => ({ id, display_title, conclusion, created_at, updated_at }))));
    // gh api ... --jq ... : answer with the simulated cancelled runs (the jq projection is already applied).
    fs.writeFileSync(path.join(tmp, 'gh'), `#!/bin/bash\ncat "${tmp}/runs.json"\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(tmp, 'npx'), `#!/bin/bash
for a in "$@"; do case "$a" in --report=*) R="\${a#--report=}";; esac; done
echo "$* SAFE=$SHOW_REFRESH_SAFE" >> "${tmp}/calls"
printf '{"outcome":"published"}' > "$R"
`, { mode: 0o755 });
    const env = {};
    const ctx = { event: run.event, inputs: run.inputs, vars: { SHOW_REFRESH_PUBLISH_WRITES: writesVar }, runId: run.id };
    for (const [k, v] of Object.entries(step.env)) if (!/SUPABASE/.test(k)) env[k] = String(/^\$\{\{/.test(v) && v.split('${{').length === 2 && !/secrets\.|github\.token/.test(v) ? evalExpr(v, ctx) : '');
    env.TRIGGER = 'sim';
    execFileSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', step.run], {
      cwd: ROOT,
      env: { PATH: `${tmp}:${process.env.PATH}`, HOME: tmp, RUNNER_TEMP: tmp, GITHUB_STEP_SUMMARY: path.join(tmp, 'summary'), GITHUB_REPOSITORY: 'o/r', GITHUB_RUN_ID: String(run.id), ...env },
      stdio: 'pipe',
    });
    const calls = fs.existsSync(path.join(tmp, 'calls')) ? fs.readFileSync(path.join(tmp, 'calls'), 'utf8').trim().split('\n').filter(Boolean) : [];
    return calls.map((c) => ({ mode: (c.match(/--(write|dry-run)/) || [])[1], only: ((c.match(/--only=(\S+)/) || [])[1] || '').split(',').filter(Boolean), rebuildStep: c.includes('--rebuild-step'), safe: /SAFE=true/.test(c) }));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}
/** Shows a run's calls published with a write that may change the review list (what a lane write needs). */
const laneWritten = (calls) => new Set(calls.filter((c) => c.mode === 'write' && c.rebuildStep && c.safe).flatMap((c) => c.only));
const laneWrite = (shows) => ({ source: 'lane-press-night', write: true, redispatched: '', shows });

test('two lane writes for different shows queued behind a running run: both shows publish in the next run cycle', () => {
  const g = makeGroup();
  g.dispatch('schedule');                                     // the backstop is running
  const a = g.dispatch('workflow_dispatch', laneWrite('anthony-devito-jersey-boy'));
  g.tick(40 * 1000);
  g.dispatch('workflow_dispatch', laneWrite('that-tap-dance-show')); // replaces A's pending run
  assert.equal(a.conclusion, 'cancelled', 'GitHub cancelled the first pending lane write');
  g.finish((r) => execStep(g, r));                            // backstop finishes, B starts
  const b = g.finish((r) => execStep(g, r));                  // B's one run cycle
  const shows = laneWritten(b.result);
  assert.ok(shows.has('that-tap-dance-show'), 'B publishes its own show');
  assert.ok(shows.has('anthony-devito-jersey-boy'), 'B carries the replaced lane write for A (no watchdog wait)');
});

test('a backstop or post-deploy run that replaces a pending lane write publishes that show in its cycle', () => {
  for (const [event, inputs] of [['schedule', {}], ['workflow_run', {}], ['workflow_dispatch', { redispatched: 'true' }]]) {
    const g = makeGroup();
    g.dispatch('workflow_run');
    const a = g.dispatch('workflow_dispatch', laneWrite('galileo-2026'));
    g.tick(20 * 1000);
    g.dispatch(event, inputs);
    assert.equal(a.conclusion, 'cancelled');
    g.finish((r) => execStep(g, r));
    const next = g.finish((r) => execStep(g, r));
    assert.ok(laneWritten(next.result).has('galileo-2026'), `${event}${inputs.redispatched ? ' (redispatched)' : ''} carries the replaced lane write`);
    assert.equal(next.result[0].rebuildStep, false, 'its own backstop publish keeps no --rebuild-step');
  }
});

test('carrying obeys the off switch and never turns a non-writing run into a writer', () => {
  const g = makeGroup();
  g.dispatch('schedule');
  g.dispatch('workflow_dispatch', laneWrite('galileo-2026'));
  g.dispatch('schedule');
  g.finish((r) => execStep(g, r, { writesVar: 'off' }));
  const next = g.finish((r) => execStep(g, r, { writesVar: 'off' }));
  assert.equal(laneWritten(next.result).size, 0, 'SHOW_REFRESH_PUBLISH_WRITES=off: nothing is written, carried or not');
  // A lane shadow run has its own group (never replaces anything) and carries nothing.
  const s = makeGroup();
  s.dispatch('schedule');
  s.dispatch('workflow_dispatch', laneWrite('galileo-2026'));
  s.dispatch('workflow_dispatch', { source: 'lane-press-night', write: false, redispatched: '', shows: 'penelope' });
  s.finish((r) => execStep(s, r));
  const shadow = s.finish((r) => execStep(s, r));
  assert.ok(shadow.result.every((c) => c.mode === 'dry-run'), 'a shadow run stays a dry run');
});

test('lane-carry: carriedShows reads cancelled lane write titles inside the window only', () => {
  const now = Date.parse('2026-12-09T23:30:00Z');
  const t = (min) => new Date(now - min * 60000).toISOString();
  const runs = [
    { id: 1, display_title: `${carry.RUN_TITLE_PREFIX}a-show`, conclusion: 'cancelled', created_at: t(5) },
    { id: 2, display_title: `${carry.RUN_TITLE_PREFIX}b-show,c-show`, conclusion: 'cancelled', created_at: t(29) },
    { id: 3, display_title: `${carry.RUN_TITLE_PREFIX}old-show`, conclusion: 'cancelled', created_at: t(31) },
    { id: 4, display_title: 'Publish Show Refresh', conclusion: 'cancelled', created_at: t(1) },
    { id: 5, display_title: `${carry.RUN_TITLE_PREFIX}done-show`, conclusion: 'success', created_at: t(1) },
    { id: 6, display_title: `${carry.RUN_TITLE_PREFIX}self-show`, conclusion: 'cancelled', created_at: t(1) },
    { id: 7, display_title: `${carry.RUN_TITLE_PREFIX}../etc,ok-show`, conclusion: 'cancelled', created_at: t(1) },
  ];
  assert.deepEqual(carry.carriedShows({ runs, selfRunId: 6, now }), ['a-show', 'b-show', 'c-show', 'ok-show']);
  assert.deepEqual(carry.planCarry({ event: 'schedule', write: 'false', carried: ['a-show'] }), { lane: [], carry: [] });
  assert.deepEqual(carry.planCarry({ event: 'schedule', write: 'true', carried: ['a-show'] }), { lane: [], carry: ['a-show'] });
  assert.deepEqual(carry.planCarry({ event: 'workflow_dispatch', source: 'lane-press-night', write: 'true', shows: 'z-show', carried: ['a-show'] }), { lane: ['z-show', 'a-show'], carry: [] });
  assert.deepEqual(carry.planCarry({ event: 'workflow_dispatch', source: 'lane-press-night', write: 'false', shows: 'z-show', carried: ['a-show'] }), { lane: ['z-show'], carry: [] });
});

test('lane-carry: the window runs from the cancel, and a lane write dispatched after the data checkout is left to the next run', () => {
  const now = Date.parse('2026-12-09T23:30:00Z');
  const t = (min) => new Date(now - min * 60000).toISOString();
  const runs = [
    // queued 40 min ago, replaced 5 min ago: still carried (the window runs from updated_at, the cancel)
    { id: 1, display_title: `${carry.RUN_TITLE_PREFIX}long-queue`, conclusion: 'cancelled', created_at: t(40), updated_at: t(5) },
    // dispatched 2 min ago, after this run checked out core data 3 min ago: its reviews may not be in this checkout
    { id: 2, display_title: `${carry.RUN_TITLE_PREFIX}after-checkout`, conclusion: 'cancelled', created_at: t(2), updated_at: t(1) },
    { id: 3, display_title: `${carry.RUN_TITLE_PREFIX}before-checkout`, conclusion: 'cancelled', created_at: t(4), updated_at: t(3) },
  ];
  assert.deepEqual(carry.carriedShows({ runs, now, dataAt: t(3) }), ['before-checkout', 'long-queue']);
  assert.deepEqual(carry.carriedShows({ runs, now }), ['after-checkout', 'before-checkout', 'long-queue'], 'no checkout time known: carry all');
  // the CLI reads DATA_AT from the workflow step and lists a wider created>= range so a long-queued run is seen
  let args = null;
  const plan = carry.main({ now, env: { EVENT: 'schedule', WRITE: 'true', GITHUB_REPOSITORY: 'o/r', DATA_AT: t(3) }, exec: (c, a) => { args = a; return JSON.stringify(runs); }, log: () => {} });
  assert.deepEqual(plan, { lane: [], carry: ['before-checkout', 'long-queue'] });
  assert.ok(args.includes(`created=>=${new Date(now - 2 * carry.WINDOW_MS).toISOString().replace(/\.\d{3}Z$/, 'Z')}`));
  assert.ok(args.some((a) => /updated_at/.test(a)), 'the API query returns updated_at');
});

test('lane-carry CLI fails open: an API error carries nothing and warns', () => {
  const lines = [];
  const plan = carry.main({ env: { EVENT: 'schedule', WRITE: 'true', GITHUB_REPOSITORY: 'o/r' }, exec: () => { throw new Error('HTTP 403 rate limit'); }, log: (m) => lines.push(m) });
  assert.deepEqual(plan, { lane: [], carry: [] });
  assert.ok(lines.some((l) => /::warning::.*could not list replaced lane writes/.test(l)));
});

test('watchdog: a review counts only as a review row with the published score, not a bare URL on the page', async () => {
  const U = 'https://example.com/review-one';
  const page = (body) => async (url) => url.includes('reviews.json')
    ? { ok: true, headers: { get: () => 'abc' }, json: async () => [] }
    : { ok: true, text: async () => body };
  const probe = (body) => publish.fetchStoreLiveFrom('https://site.test', { fetchImpl: page(body) })('galileo');
  const OTHER = 'https://example.com/another-review';
  const otherRow = `self.__next_f.push([1,"{\\"url\\":\\"${OTHER}\\",\\"reviewScore\\":70}"])`;
  const linkOnly = await probe(`<a href="${U}">read</a>${otherRow}`);
  assert.equal(publish.reviewsPresent(linkOnly, [U]), false, 'a link is not a published review');
  assert.equal(publish.reviewsPresent(await probe(`<a href="${U}">read</a>`), [U]), null, 'no review row readable at all: unknown, never a re-dispatch');
  const row = await probe(`self.__next_f.push([1,"{\\"url\\":\\"${U}\\",\\"publishDate\\":\\"2026-12-09\\",\\"tier\\":1,\\"reviewScore\\":82}"])`);
  assert.equal(publish.reviewsPresent(row, [U]), true);
  assert.equal(publish.reviewsPresent(row, [U], { [U]: 82 }), true);
  assert.equal(publish.reviewsPresent(row, [U], { [U]: 81.6 }), true, 'the page shows whole points');
  assert.equal(publish.reviewsPresent(row, [U], { [U]: 64 }), false, 'a rescore is not live while the old score is served');
  assert.equal(publish.reviewsPresent(await probe('<p>No reviews yet</p>'), [U]), false, 'no rows and the URL nowhere on the page: absent, re-dispatch');
  const badScore = await probe(`self.__next_f.push([1,"{\\"url\\":\\"${U}\\",\\"reviewScore\\":82}"])`);
  badScore.reviews.set([...badScore.reviews.keys()][0], NaN);
  assert.equal(publish.reviewsPresent(badScore, [U], { [U]: 82 }), false, 'an unreadable served score is a mismatch, never a pass');
  // The port's watchdog passes the scores it was promised and re-dispatches while they are not served.
  let fire = null;
  const calls = [];
  const port = createStoreRefreshPort({ show: 'galileo-2026', mode: 'on', now: () => 0, exec: (c, a) => { calls.push(a); return ''; }, setTimer: (fn) => { fire = fn; },
    checkLive: async (urls, scores) => publish.reviewsPresent(row, urls, scores) });
  await port.refresh({ expectedUrls: [U], expectedScores: { [U]: 64 } });
  await fire();
  assert.equal(port.stats().watchdogRedispatched, 1, 'wrong score served -> one re-dispatch');
});

test('two-show replay of real press nights (Galileo + The Conversation): 0 lost lane writes with the carry, some without', async () => {
  const { replayGroup } = require('../../scripts/lib/show-refresh/group-replay.js');
  const { waves } = require('../../scripts/replay-lane-store-refresh.js');
  const rec = (f) => JSON.parse(fs.readFileSync(path.join(ROOT, 'tests', 'fixtures', 'bro-9013', f), 'utf8'));
  const g = waves(rec('galileo-2026-2026-12-06.json'));
  const c = waves(rec('the-conversation-off-broadway-2026-2026-12-07.json'));
  for (const offsetMin of [0, 7, 20]) {
    const shift = g[0] + offsetMin * 60000 - c[0];
    const shows = [{ showId: 'galileo-2026', times: g }, { showId: 'the-conversation-off-broadway-2026', times: c.map((x) => x + shift) }];
    const on = await replayGroup({ shows });
    assert.ok(on.cancelledLaneWrites > 0, `offset ${offsetMin}: GitHub must replace some lane writes for the replay to mean anything`);
    assert.equal(on.lostWrites, 0, `offset ${offsetMin}: lost ${JSON.stringify(on.lost)}`);
    for (const p of on.perShow) {
      assert.equal(p.unpublished, 0);
      assert.equal(p.stats.watchdogRedispatched, 0, `${p.show} needed the watchdog`);
      assert.ok(p.maxLatencyMin < 15, `${p.show} slowest ${p.maxLatencyMin} min`);
    }
    const off = await replayGroup({ shows, useCarry: false });
    assert.ok(off.lostWrites > 0, `offset ${offsetMin}: the model must show the bug without the carry`);
  }
});
