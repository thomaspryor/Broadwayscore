// BRO-8880 class guards: (1) a run's loop never awaits a URL_FIND search past its time budget,
// (2) the sweep's pass gap drains the Wayback prefix lane instead of sleeping,
// (3) a review whose only open method is Wayback prefix work waits for the lane, not for another paid SERP pass.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const UFP = require('./gap-url-find-pool.js');
const W = require('./gap-url-find-sweep.js');
const GUF = require('./gap-url-find.js');

test('raceDeadline: a search that never settles yields DEADLINE after msLeft', async () => {
  const t0 = Date.now();
  const r = await UFP.raceDeadline(new Promise(() => {}), 50);
  assert.equal(r, UFP.DEADLINE);
  assert.ok(Date.now() - t0 < 1000);
});

test('raceDeadline keeps a bare process alive until DEADLINE (an unref timer let it exit unresolved; land run 47797676401)', async () => {
  const { execFileSync } = await import('node:child_process');
  const lib = path.join(here, 'gap-url-find-pool.js');
  const out = execFileSync(process.execPath, ['-e', `const U=require(${JSON.stringify(lib)});U.raceDeadline(new Promise(()=>{}),100).then(r=>process.stdout.write(r===U.DEADLINE?'deadline':'other'))`], { encoding: 'utf8', timeout: 10000 });
  assert.equal(out, 'deadline');
});

test('raceDeadline: a fast search returns its value; no time left returns DEADLINE at once', async () => {
  assert.equal(await UFP.raceDeadline(Promise.resolve('got'), 1000), 'got');
  assert.equal(await UFP.raceDeadline(new Promise(() => {}), 0), UFP.DEADLINE);
  assert.equal(await UFP.raceDeadline(new Promise(() => {}), -5), UFP.DEADLINE);
});

test('driver: every await on a pooled or in-place URL_FIND search is raced against the budget', () => {
  const src = fs.readFileSync(path.join(here, '..', 'gap-recovery-driver.js'), 'utf8');
  const awaits = src.split('\n').filter((l) => /await\b/.test(l) && /ufPool\.(waitAny|take)\(|ufSearch\(c,/.test(l));
  assert.ok(awaits.length >= 2, 'expected the wait and take/search awaits');
  for (const l of awaits) assert.match(l, /UFP\.raceDeadline\(/, `unraced await: ${l.trim()}`);
  // The budget check runs before the URL_FIND step (the 'wait' step used to sit above the only check).
  const loop = src.slice(src.indexOf('for (let k = 0; k < order.length; k++)'));
  assert.ok(loop.indexOf('Date.now() - start > OPTS.timeBudgetMs') < loop.indexOf("ufStep === 'wait'"));
});

test('passGapLaneMin: chunks up to 30 min, never past the next pass or into the nightly window', () => {
  assert.equal(W.passGapLaneMin({ msLeft: 4 * 3600e3, windowMin: 300 }), 30);
  assert.equal(W.passGapLaneMin({ msLeft: 10 * 60e3, windowMin: 300 }), 10);
  assert.equal(W.passGapLaneMin({ msLeft: 4 * 3600e3, windowMin: 12 }), 12);
  assert.equal(W.passGapLaneMin({ msLeft: 4 * 3600e3, windowMin: 0 }), 0);
  assert.equal(W.passGapLaneMin({ msLeft: 60e3, windowMin: 300 }), 0);
  assert.equal(W.passGapLaneMin({ msLeft: 4 * 3600e3, windowMin: 300, disabled: true }), 0);
});

test('sweep: the pass-gap wait runs the lane (not a bare sleep)', () => {
  const src = fs.readFileSync(path.join(here, '..', 'gap-url-find-sweep.js'), 'utf8');
  const i = src.indexOf('(per-review backoff)');
  const block = src.slice(i, i + 1200);
  assert.match(block, /passGapLaneMin\(/);
  assert.match(block, /runLaneGap\(chunk, 'pass gap'\)/);
});

const row = (methods, extra = {}) => ({ strategy: 'URL_FIND', outcome: 'no_evidence', ts: '2026-12-07T08:30:00Z', detail: { methods, ...extra } });
const waitingOnly = { AGG_LINK: 'no_candidates', OUTLET_SITEMAP: 'not_applicable', SLUG_GUESS: 'candidates_refused', WAYBACK_CDX: 'pending_index', COMMON_CRAWL: 'no_candidates', SERP: 'no_candidates' };

test('onlyWaybackLanePending: true only when Wayback prefix work is the one open method', () => {
  assert.equal(GUF.onlyWaybackLanePending(row(waitingOnly)), true);
  assert.equal(GUF.onlyWaybackLanePending(row({ ...waitingOnly, COMMON_CRAWL: 'error' })), false, 'CC error still needs a retry');
  assert.equal(GUF.onlyWaybackLanePending(row({ ...waitingOnly, SERP: 'skipped_paid' })), false, 'SERP never ran');
  assert.equal(GUF.onlyWaybackLanePending(row({ ...waitingOnly, WAYBACK_CDX: 'no_candidates' })), false);
  assert.equal(GUF.onlyWaybackLanePending(row(waitingOnly, { methodErrors: { WAYBACK_CDX: 'partial: 2/3 queries failed' } })), false, 'failed queries retry');
});

test('urlFindEligibility: waits for the lane while the queue holds its query, eligible again once answered', () => {
  const tries = [row(waitingOnly)];
  const nowMs = Date.parse('2026-12-08T12:00:00Z'); // past the 20h cooldown
  assert.deepEqual(GUF.urlFindEligibility(tries, { nowMs, waybackLaneWaiting: true }), { ok: false, reason: 'url_find_waiting_wayback_lane' });
  assert.equal(GUF.urlFindEligibility(tries, { nowMs, waybackLaneWaiting: false }).ok, true);
  assert.equal(GUF.urlFindEligibility([row({ ...waitingOnly, COMMON_CRAWL: 'error' })], { nowMs, waybackLaneWaiting: true }).ok, true);
});

test('passGapShouldRest: rest after no lane, a sub-minute lane, or an early stop; not after a full chunk', () => {
  assert.equal(W.passGapShouldRest(null), true);
  assert.equal(W.passGapShouldRest({ ms: 5e3, stopped: null }), true);
  assert.equal(W.passGapShouldRest({ ms: 20 * 60e3, stopped: 'backoff_exceeds_budget' }), true);
  assert.equal(W.passGapShouldRest({ ms: 30 * 60e3, stopped: null }), false);
});

test('sweep: the lane runs async and is in LIVE, so SIGTERM is never held by a blocking spawnSync', () => {
  const src = fs.readFileSync(path.join(here, '..', 'gap-url-find-sweep.js'), 'utf8');
  const fn = src.slice(src.indexOf('function runLaneGap('), src.indexOf('/** One pass = rounds until'));
  assert.doesNotMatch(fn, /spawnSync\(/);
  assert.match(fn, /LIVE\.add\(child\)/);
  for (const m of src.matchAll(/[^\n]*runLaneGap\([^)]*\)[^\n]*/g)) if (!/function runLaneGap/.test(m[0])) assert.match(m[0], /await runLaneGap\(/, m[0].trim());
});
