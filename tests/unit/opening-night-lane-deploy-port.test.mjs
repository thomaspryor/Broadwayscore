// BRO-6649 (plan v2 Step 3): the lane's deploy port. Real functions only (CLAUDE.md section 15); the dispatcher and pager are stubs,
// so nothing here starts a Vercel deploy.
// LIVE-DATA-LANE: one test checks isBroadwayLaneShow against the real data/shows.json when core data is checked out (skipped
// otherwise) and against tmp <dir>/data/shows.json fixtures, since it takes a repo dir; every other test uses synthetic urls only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
process.on('exit', require('../../scripts/lib/shows-json-fixture.js').useShowsFixture([{ id: 'test-show-2026', title: 'Test Show', category: 'broadway', market: 'broadway', openingDate: '2026-12-01' }])); // BRO-8107: no live shows.json
const dp = require('../../scripts/lib/opening-night-lane/deploy-port.js');
const pub = require('../../scripts/lib/opening-night-lane/publish.js');

const SHOW = 'test-show-2026';
const U = (n) => `https://example.com/review-${n}`;
const doc = (...ns) => ({ rv: ns.map((n) => ({ u: U(n) })) });
function mk(extra = {}) {
  let t = 0; const calls = []; const pages = [];
  const port = dp.createDeployPort({
    show: SHOW, night: '2026-10-30', now: () => t, log: () => {}, ...extra,
    dispatch: extra.dispatch || (async () => { calls.push(t); return { ok: true }; }),
    page: async (o) => { pages.push(o); },
  });
  return { port, calls, pages, tick: (ms) => { t += ms; } };
}

test('one dispatch per batch, and none while one is in flight', async () => {
  const { port, calls } = mk();
  assert.deepEqual(port.deploy({ expectedUrls: [U(1)] }), { dispatched: true });
  assert.equal(port.deploy({ expectedUrls: [U(2)] }).coalesced, true);
  assert.equal(port.deploy({ expectedUrls: [U(3)] }).coalesced, true);
  await port.idle();
  assert.equal(calls.length, 1);
});

test('deploy() returns before the dispatch call finishes (it never spends the batch verify budget)', async () => {
  let release; const gate = new Promise((r) => { release = r; });
  const { port } = mk({ dispatch: async () => { await gate; return { ok: true }; } });
  const r = port.deploy({ expectedUrls: [U(1)] }); // synchronous
  assert.equal(r.dispatched, true);
  assert.equal(port.deploy({ expectedUrls: [U(2)] }).coalesced, true, 'a second batch during the slow dispatch queues, it does not dispatch');
  release(); await port.idle();
});

test('the open dispatch ends when its URLs are seen live; queued URLs not yet live get one trailing dispatch', async () => {
  const { port, calls, tick } = mk();
  port.deploy({ expectedUrls: [U(1)] }); await port.idle();
  tick(60_000);
  port.deploy({ expectedUrls: [U(2)] }); // batch B arrives at +1 min
  port.observe(doc(1)); await port.idle(); // site shows A only
  assert.equal(calls.length, 2, 'trailing dispatch for B');
  port.observe(doc(1, 2)); await port.idle();
  assert.equal(port.isOpen(), false);
  assert.equal(calls.length, 2);
});

test('a batch that rode an in-progress dispatch needs no dispatch of its own once live', async () => {
  const { port, calls } = mk();
  port.deploy({ expectedUrls: [U(1)] });
  assert.equal(port.deploy({ expectedUrls: [U(2)] }).coalesced, true); // the gh call has not returned yet
  await port.idle();
  port.observe(doc(1, 2)); await port.idle();
  assert.equal(calls.length, 1);
  assert.equal(port.isOpen(), false);
});

test('a batch that rode a dispatch whose build missed it goes round again when that dispatch closes', async () => {
  const { port, calls, tick } = mk();
  port.deploy({ expectedUrls: [U(1)] });
  port.deploy({ expectedUrls: [U(2)] });
  await port.idle();
  tick(dp.CEILING_MS + 1);
  port.observe(doc(1)); await port.idle(); // ceiling passed, U2 still not live
  assert.equal(calls.length, 2);
});

// BRO-8657 Inter Alia 2026-12-01: 15 reviews pushed at 04:40:42Z queued behind the 04:38:13 dispatch until it was seen
// live (04:50:38), though that build had pulled core data before their push and could never carry them.
test('BRO-8657: a batch landing after the open dispatch returned is dispatched at once, not after that build goes live', async () => {
  const { port, calls, tick } = mk();
  port.deploy({ expectedUrls: [U('tb')] }); await port.idle(); // 04:38:13
  tick(149_000); // 04:40:42
  assert.equal(port.deploy({ expectedUrls: [U(1), U(2), U(3)] }).dispatched, true);
  await port.idle();
  assert.deepEqual(calls, [0, 149_000]);
  port.observe(doc('tb')); await port.idle(); // the first build goes live: nothing trails, the second is still open
  assert.equal(calls.length, 2);
  assert.equal(port.isOpen(), true);
  port.observe(doc('tb', 1, 2, 3)); await port.idle();
  assert.equal(port.isOpen(), false);
  assert.equal(calls.length, 2);
});

test('past MAX_OPEN open dispatches a batch queues, and trails once a slot frees', async () => {
  const { port, calls } = mk({ maxOpen: 2 });
  port.deploy({ expectedUrls: [U(1)] }); await port.idle();
  port.deploy({ expectedUrls: [U(2)] }); await port.idle();
  assert.equal(port.deploy({ expectedUrls: [U(3)] }).coalesced, true);
  await port.idle();
  assert.equal(calls.length, 2);
  port.observe(doc(1)); await port.idle(); // the first closes: the queued batch trails
  assert.equal(calls.length, 3);
  port.observe(doc(1, 2, 3)); await port.idle();
  assert.equal(port.isOpen(), false);
  assert.equal(calls.length, 3);
});

test('a batch with nothing landed dispatches nothing', async () => {
  const { port, calls } = mk();
  assert.equal(port.deploy({ expectedUrls: [] }).dispatched, false);
  await port.idle();
  assert.equal(calls.length, 0);
});

test('the in-flight state ends at the ceiling, and a URL that never shows is dispatched at most MAX times in total', async () => {
  const { port, calls, tick } = mk();
  port.deploy({ expectedUrls: [U(1)] }); await port.idle();
  for (let i = 0; i < 20; i++) { tick(dp.CEILING_MS + 1); port.observe(doc()); await port.idle(); } // 20 ceilings, never live
  assert.equal(calls.length, dp.MAX_DISPATCHES_PER_URL);
  // a re-queued batch carrying the same URL (lane-runner puts missing rows back) does not reset the cap
  port.deploy({ expectedUrls: [U(1)] }); await port.idle();
  assert.equal(calls.length, dp.MAX_DISPATCHES_PER_URL);
});

test('a failed dispatch pages once (digest), does not throw, and its URLs are retried on the next poll', async () => {
  let n = 0;
  const { port, pages } = mk({ dispatch: async () => (++n === 1 ? { ok: false, error: 'HTTP 500' } : { ok: true }) });
  port.deploy({ expectedUrls: [U(1)] }); await port.idle();
  assert.equal(pages.length, 1);
  assert.equal(pages[0].disposition, 'digest');
  assert.match(pages[0].conditionKey, /lane-deploy-dispatch:test-show-2026:2026-10-30/);
  port.observe(doc()); await port.idle(); // not live yet: retry
  assert.equal(n, 2);
  assert.equal(port.isOpen(), true);
});

test('ghDispatcher dispatches vercel-deploy.yml with the press-night source and retries rate limits', async () => {
  const argvs = []; let n = 0; const slept = []; let opts;
  const d = dp.ghDispatcher({ sleep: async (ms) => { slept.push(ms); }, exec: (cmd, args, o) => { opts = o; argvs.push([cmd, ...args]); if (++n < 3) throw Object.assign(new Error('x'), { stderr: 'HTTP 403 rate limit' }); return ''; } });
  assert.deepEqual(await d(), { ok: true });
  assert.deepEqual(argvs[0], ['gh', 'workflow', 'run', 'vercel-deploy.yml', '--ref', 'main', '-f', 'source=lane-press-night']);
  assert.deepEqual(slept, [5000, 15000]);
  assert.ok(opts.timeout > 0 && opts.timeout <= 60_000, 'gh must not be able to hang the event loop');
  const denied = dp.ghDispatcher({ sleep: async () => { throw new Error('should not sleep'); }, exec: () => { throw Object.assign(new Error('x'), { stderr: 'HTTP 403: Resource not accessible by integration' }); } });
  assert.equal((await denied()).ok, false, 'a permissions 403 is not retried');
  const bad = dp.ghDispatcher({ sleep: async () => {}, exec: () => { throw Object.assign(new Error('x'), { stderr: 'HTTP 404 not found' }); } });
  assert.equal((await bad()).ok, false);
});

function publishWith(live, { timeoutMs = 60_000, withdrawn } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro6649-'));
  let t = 0; const deployed = []; const timeoutPages = [];
  const row = { showId: SHOW, outlet: 'Out', criticName: 'C', url: U(1), assignedScore: 80, contentTier: 'complete', productionVerified: 'aggregator', openingNightLane: { show: SHOW, night: '2026-10-30', source: 'aggregator', seenAt: '2026-10-31T00:30:00.000Z' } };
  const ports = {
    updateReviews: async (fn) => fn({ reviews: [] }) && { applied: [row], added: 1, replaced: 0, kept: 0 },
    regenShow: async () => ({ missing: [] }),
    deploy: async (a) => { deployed.push(a); return {}; },
    fetchLiveShow: async () => live(t),
    pageLiveTimeout: async (o) => { timeoutPages.push(o); },
  };
  return { dir, deployed, timeoutPages, run: () => pub.publishLaneReviews({ show: SHOW, night: '2026-10-30', rows: [{ key: U(1), row }], ledgerDir: dir, ports, dryRun: true, now: () => t, sleep: async (ms) => { t += ms; }, pollMs: 15_000, timeoutMs, withdrawn }) };
}

test('publish hands the deploy port the batch URLs; verified-live comes from the site fetch', async () => {
  const h = publishWith((t) => (t >= 30_000 ? doc(1) : doc()));
  const res = await h.run();
  assert.deepEqual(h.deployed[0], { show: SHOW, night: '2026-10-30', expectedUrls: [U(1)], expectedScores: { [U(1)]: 80 } }); // BRO-9013: the watchdog checks the score too
  assert.equal(res.verified.length, 1);
  assert.equal(res.timedOut, false);
  assert.equal(res.ms, 30_000, 'live-at is the first poll that saw the URL, not the dispatch');
  assert.equal(h.timeoutPages.length, 0);
  fs.rmSync(h.dir, { recursive: true, force: true });
});

test('publish pages once on timeout and reports the rows as missing (lane keeps the lease and re-queues)', async () => {
  const h = publishWith(() => doc());
  const res = await h.run();
  assert.equal(res.timedOut, true);
  assert.deepEqual(res.missing, [U(1)]);
  assert.equal(h.timeoutPages.length, 1);
  assert.deepEqual(h.timeoutPages[0].missing.length, 1);
  fs.rmSync(h.dir, { recursive: true, force: true });
});

test('night job: a job-level permissions block keeps contents: write beside actions: write; other jobs get no actions: write', () => {
  const y = fs.readFileSync(new URL('../../.github/workflows/opening-night-lane-live.yml', import.meta.url), 'utf8');
  const night = y.slice(y.indexOf('\n  night:'), y.indexOf('\n  shadow:'));
  assert.match(night, /permissions:\n\s+contents: write\n\s+actions: write/);
  assert.match(night, /OPENING_NIGHT_LANE_DEPLOY_DISPATCH: '1'/);
  assert.match(night, /GH_TOKEN: \$\{\{ github\.token \}\}/);
  // BRO-6621: night-wait re-dispatches itself (gh workflow run), so it holds actions: write with read-only contents.
  const nightWait = y.slice(y.indexOf('\n  night-wait:'), y.indexOf('\n  night:'));
  assert.match(nightWait, /permissions:\n\s+contents: read\n\s+actions: write/);
  assert.doesNotMatch(y.slice(0, y.indexOf('\n  night-wait:')) + y.slice(y.indexOf('\n  shadow:')), /actions: write/);
});

const real = require('../../scripts/lib/opening-night-lane/real-ports.js');
test('real ports: dispatch is off unless the env switch is set; with it on, fetchLiveShow feeds the deploy port', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro6649rp-'));
  fs.mkdirSync(path.join(dir, 'data'));
  fs.writeFileSync(path.join(dir, 'data', 'reviews.json'), '{"reviews":[]}');
  fs.writeFileSync(path.join(dir, 'reviews.json'), '{"reviews":[]}');
  const base = { show: SHOW, repoDir: dir, coreDir: dir, holder: 'h', fetchImpl: async () => ({ ok: true, json: async () => doc(1) }) };
  const dispatched = [];
  const off = real.createRealPublishPorts({ ...base, env: {}, dispatchDeploy: undefined });
  assert.match((await off.deploy({ expectedUrls: [U(1)] })).shippedBy, /core-data push/);
  const on = real.createRealPublishPorts({ ...base, env: {}, dispatchDeploy: async () => { dispatched.push(1); return { ok: true }; }, page: async () => {} });
  await on.deploy({ show: SHOW, night: '2026-10-30', expectedUrls: [U(1), U(2)] });
  await on.fetchLiveShow(SHOW); // shows U(1) only
  assert.equal(dispatched.length, 1, 'U(2) is still missing: the open dispatch stays open, no second one');
  const timeoutPages = []; let marked = 0;
  const emailNow = real.createRealPublishPorts({ ...base, env: {}, page: async (o) => { timeoutPages.push(o); return { delivered: true }; }, autoFixFirstGate: async () => ({ email: true, preamble: 'Fix did not hold.', markEscalated: async () => { marked += 1; } }) });
  await emailNow.pageLiveTimeout({ show: SHOW, night: '2026-10-30', missing: [U(2)], ms: 1_800_000 });
  assert.equal(timeoutPages[0].disposition, 'human');
  assert.match(timeoutPages[0].description, /^Fix did not hold\./);
  assert.equal(marked, 1, 'the escalation is marked on the card after the email');
  // An email that was not delivered must leave the card unmarked so the next timeout retries it.
  let marked2 = 0;
  const undelivered = real.createRealPublishPorts({ ...base, env: {}, page: async () => ({ delivered: false }), autoFixFirstGate: async () => ({ email: true, preamble: 'p', markEscalated: async () => { marked2 += 1; } }) });
  await undelivered.pageLiveTimeout({ show: SHOW, night: '2026-10-30', missing: [U(2)], ms: 1_800_000 });
  assert.equal(marked2, 0, 'undelivered email: card not marked escalated');
  // BRO-7232: while a fix card is open (email:false) nobody is paged for a non-Broadway show; a gate crash pages like
  // notify-failure does.
  fs.writeFileSync(path.join(dir, 'data', 'shows.json'), JSON.stringify({ shows: [{ id: SHOW, category: 'off-broadway' }] }));
  const held = real.createRealPublishPorts({ ...base, env: {}, page: async (o) => { timeoutPages.push(o); }, autoFixFirstGate: async () => ({ email: false, action: 'file' }) });
  await held.pageLiveTimeout({ show: SHOW, night: '2026-10-30', missing: [U(2)], ms: 1_800_000 });
  assert.equal(timeoutPages.length, 1, 'auto-fix-first holds the page for a non-Broadway show');
  // BRO-7235 (owner decision BRO-5479): a Broadway show emails right away even while the fix card is open.
  fs.writeFileSync(path.join(dir, 'data', 'shows.json'), JSON.stringify({ shows: [{ id: SHOW, category: 'broadway' }] }));
  let filed = 0;
  const bway = real.createRealPublishPorts({ ...base, env: {}, page: async (o) => { timeoutPages.push(o); }, autoFixFirstGate: async () => { filed += 1; return { email: false, action: 'file' }; } });
  await bway.pageLiveTimeout({ show: SHOW, night: '2026-10-30', missing: [U(2)], ms: 1_800_000 });
  assert.equal(filed, 1, 'the auto-fix card is still filed');
  assert.equal(timeoutPages.length, 2, 'a Broadway opening emails the owner right away');
  assert.equal(timeoutPages[1].disposition, 'human');
  timeoutPages.pop();
  const crashed = real.createRealPublishPorts({ ...base, env: {}, page: async (o) => { timeoutPages.push(o); }, autoFixFirstGate: async () => { throw new Error('linear down'); } });
  await crashed.pageLiveTimeout({ show: SHOW, night: '2026-10-30', missing: [U(2)], ms: 1_800_000 });
  assert.equal(timeoutPages.length, 2, 'a gate failure still pages');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('BRO-7235: isBroadwayLaneShow fails open, says no only for a known non-Broadway show', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro7235-'));
  fs.mkdirSync(path.join(dir, 'data'));
  assert.equal(real.isBroadwayLaneShow('x-2026', dir), true, 'no shows.json: fail open');
  assert.equal(real.isBroadwayLaneShow('x-off-broadway-2026', dir), false, 'market suffix');
  assert.equal(real.isBroadwayLaneShow('x-west-end-2026', dir), false);
  fs.writeFileSync(path.join(dir, 'data', 'shows.json'), JSON.stringify({ shows: [{ id: 'a-2026', category: 'west-end' }, { id: 'b-2026', category: 'broadway' }, { id: 'c-2026' }] }));
  assert.equal(real.isBroadwayLaneShow('a-2026', dir), false);
  assert.equal(real.isBroadwayLaneShow('b-2026', dir), true);
  assert.equal(real.isBroadwayLaneShow('c-2026', dir), true, 'no category: fail open');
  assert.equal(real.isBroadwayLaneShow('missing-2026', dir), true, 'unknown id: fail open');
  // Real data, only when core data is checked out (a missing file reads "yes", which would prove nothing): every
  // Broadway record reads Broadway and every non-Broadway record does not.
  const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..', '..');
  const showsPath = path.join(root, 'data', 'shows.json');
  if (fs.existsSync(showsPath)) {
    const shows = JSON.parse(fs.readFileSync(showsPath, 'utf8')).shows;
    const bway = shows.find((x) => x.category === 'broadway');
    const other = shows.find((x) => x.category && x.category !== 'broadway');
    assert.equal(real.isBroadwayLaneShow(bway.id, root), true);
    assert.equal(real.isBroadwayLaneShow(other.id, root), false);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

// BRO-8657 / BRO-8656: a syndicated copy that a later batch takes down never reaches the site. Waiting for it ran the
// full 30-min timeout on Inter Alia (2026-12-01) and paged "not live" for a row removed on purpose.
test('a row withdrawn by a later batch is not awaited and never pages as not live', async () => {
  let asked = 0;
  const h = publishWith(() => ({ rv: [] }), { withdrawn: (k) => { asked++; return k === U(1); } });
  const res = await h.run();
  assert.equal(res.timedOut, false);
  assert.deepEqual(res.withdrawn, [U(1)]);
  assert.deepEqual(res.missing, []);
  assert.equal(h.timeoutPages.length, 0);
  assert.ok(asked >= 1);
});

test('without a withdrawn check, a row the site never shows still times out and pages', async () => {
  const h = publishWith(() => ({ rv: [] }));
  const res = await h.run();
  assert.equal(res.timedOut, true);
  assert.equal(h.timeoutPages.length, 1);
});

test('BRO-8657: onDataPushed fires only after the data push succeeds (a failed push never releases a copy)', async () => {
  const row = { showId: SHOW, outlet: 'Out', criticName: 'C', url: U(1), assignedScore: 80, contentTier: 'complete', productionVerified: 'aggregator', openingNightLane: { show: SHOW, night: '2026-10-30', source: 'aggregator', seenAt: '2026-10-31T00:30:00.000Z' } };
  const run = async (pushOk) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro8657p-'));
    const order = []; let t = 0;
    const ports = {
      updateReviews: async (fn) => { order.push('merge'); return fn({ reviews: [] }) && { applied: [row], added: 1, replaced: 0, kept: 0 }; },
      pushData: async () => { order.push('push'); return { ok: pushOk, stderr: 'rejected' }; },
      isLeased: async () => true,
      regenShow: async () => { order.push('regen'); return { missing: [] }; },
      deploy: async () => { order.push('deploy'); return {}; },
      fetchLiveShow: async () => doc(1),
    };
    let err = null;
    try {
      await pub.publishLaneReviews({ show: SHOW, night: '2026-10-30', rows: [{ key: U(1), row }], ledgerDir: dir, ports, now: () => t, sleep: async (ms) => { t += ms; }, pollMs: 15_000, onDataPushed: () => order.push('signal') });
    } catch (e) { err = e; }
    fs.rmSync(dir, { recursive: true, force: true });
    return { order, err };
  };
  const ok = await run(true);
  assert.equal(ok.err, null);
  assert.deepEqual(ok.order, ['merge', 'push', 'signal', 'regen', 'deploy']);
  const bad = await run(false);
  assert.match(String(bad.err), /pushing core data failed/);
  assert.deepEqual(bad.order, ['merge', 'push']);
});

test('BRO-8657 review: a URL already live is not carried into a later dispatch when the trail had to wait for a slot', async () => {
  let release; let gate = null;
  const urlsPerCall = [];
  const { port } = mk({ dispatch: async () => { if (gate) await gate; return { ok: true }; } });
  port.deploy({ expectedUrls: [U(1)] }); await port.idle();
  gate = new Promise((r) => { release = r; });
  port.deploy({ expectedUrls: [U(2)] }); // its dispatch call is still running
  port.observe(doc(1)); // the first dispatch closes while the second is pending: the trail waits
  release(); gate = null; await port.idle();
  port.deploy({ expectedUrls: [U(3)] }); await port.idle(); // the next batch lands before any further poll
  for (const d of port.dispatches()) urlsPerCall.push(d.urls);
  assert.deepEqual(urlsPerCall, [[U(1)], [U(2)], [U(3)]], 'U1 was live: no dispatch after its own carries it');
});

test('BRO-8657 review: a URL riding an in-progress dispatch counts toward MAX_DISPATCHES_PER_URL', async () => {
  let release; let gate = null;
  const { port, tick } = mk({ dispatch: async () => { if (gate) await gate; return { ok: true }; } });
  port.deploy({ expectedUrls: [U(1)] }); await port.idle();
  for (let i = 0; i < 5; i++) { tick(dp.CEILING_MS + 1); port.observe(doc()); await port.idle(); } // U1 spends its cap
  const before = port.dispatches().length;
  gate = new Promise((r) => { release = r; });
  port.deploy({ expectedUrls: [U(2)] });
  port.deploy({ expectedUrls: [U(1)] }); // re-queued by the lane: rides U2's pending dispatch
  release(); gate = null; await port.idle();
  const last = port.dispatches().slice(before);
  assert.equal(last.length, 1);
  assert.deepEqual(last[0].urls, [U(2)], 'capped U1 does not ride (and so is never tracked into more dispatches)');
});
