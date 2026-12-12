// LIVE-DATA-LANE: real-ports reads data/audit/lane-deploy-durations.json (bot ledger). Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
// BRO-8909 stage 3: the store refresh in mode on. The lane stamps store-live when the store-served page carries a new
// review (before the deploy's verified-live), the port skips removal-only batches (the publisher's count-drop guard
// refuses them), and a 15-minute watchdog re-asks once when the reviews never showed up. Mode on stays behind the
// lane workflow's clamp (shadow or off) until a real shadow night shows parity.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ledger = require('../../scripts/lib/opening-night-lane/ledger.js');
const publish = require('../../scripts/lib/opening-night-lane/publish.js');
const trust = require('../../scripts/lib/opening-night-lane/trust-model.js');
const { MODES, WATCHDOG_MS, MIN_GAP_MS, planStoreRefresh, mergeArgs, createStoreRefreshPort } = require('../../scripts/lib/opening-night-lane/store-refresh-port.js');
const { createRealPublishPorts, laneShowSlug } = require('../../scripts/lib/opening-night-lane/real-ports.js');
const { canonicalUrl } = require('../../scripts/lib/opening-night-lane/discovery.js');

const SHOW = 'test-show-2026';
const NIGHT = new Date().toISOString().slice(0, 10);
const ONE = 'https://www.nytimes.com/2026/11/09/theater/test-show-review.html';
const TWO = 'https://variety.com/2026/legit/reviews/test-show-review-1236000000/';

test('ledger: store-live is a known optional stage; a night without it reports no skipped stage', () => {
  const at = (m) => new Date(Date.UTC(2026, 11, 9, 2, m)).toISOString();
  const ev = (key, stage, m) => ledger.buildEvent({ show: SHOW, night: '2026-12-09', reviewKey: key, stage, at: at(m) });
  assert.throws(() => ev(ONE, 'store-maybe', 0), /unknown stage/);
  const withStore = ['discovered', 'fetched', 'scored', 'rebuilt', 'deployed'].map((s, i) => ev(ONE, s, i)).concat([ev(ONE, 'store-live', 7), ev(ONE, 'verified-live', 15)]);
  const without = ['discovered', 'fetched', 'scored', 'rebuilt', 'deployed', 'verified-live'].map((s, i) => ev(TWO, s, i * 3));
  const states = new Map(ledger.reviewStates([...withStore, ...without]).map((r) => [r.reviewKey, r]));
  assert.equal(states.get(ONE).storeTtlMs, 7 * 60000);
  assert.equal(states.get(ONE).ttlMs, 15 * 60000);
  assert.equal(states.get(ONE).lastStage, 'verified-live', 'store-live never replaces verified-live as the last stage');
  assert.deepEqual(states.get(ONE).skipped, []);
  assert.equal(states.get(TWO).storeTtlMs, null);
  assert.deepEqual(states.get(TWO).skipped, []);
  assert.equal(ledger.rehearsalVerdict([...withStore, ...without], { expectedKeys: [ONE, TWO] }).pass, true);
  // A job-log line for store-live round-trips like any stage (the grader reads the log when the runner is gone).
  const parsed = ledger.parseLedger(withStore.map((e) => JSON.stringify(e)).join('\n'));
  assert.equal(parsed.corrupt, 0);
  assert.equal(parsed.events.filter((e) => e.stage === 'store-live').length, 1);
});

test('plan: a removal-only batch waits for the deploy; a batch with any new review is dispatched', () => {
  const base = { mode: MODES.ON, show: SHOW, now: 1_000_000 };
  assert.deepEqual(planStoreRefresh({ ...base, expectedUrls: [], absentUrls: [ONE] }), { action: 'skip', write: false, reason: 'removal-only-waits-for-deploy' });
  assert.equal(planStoreRefresh({ ...base, expectedUrls: [TWO], absentUrls: [ONE] }).action, 'dispatch');
  assert.equal(planStoreRefresh({ ...base, expectedUrls: [], absentUrls: [] }).action, 'dispatch', 'an empty batch keeps the old behaviour');
  assert.equal(planStoreRefresh(base).action, 'dispatch', 'no args keeps the old behaviour');
  assert.equal(planStoreRefresh({ ...base, mode: MODES.SHADOW, expectedUrls: [], absentUrls: [ONE] }).reason, 'removal-only-waits-for-deploy');
});

function fakeTimers() {
  const q = [];
  return { setTimer: (fn, ms) => { q.push({ fn, ms }); }, q, async fire(ms) { const due = q.filter((t) => t.ms === ms); q.splice(0, q.length, ...q.filter((t) => t.ms !== ms)); for (const t of due) await t.fn(); } };
}

test('watchdog: in mode on, a write dispatch whose reviews are not on the store page 15 min later is re-asked once', async () => {
  const calls = [];
  const logs = [];
  const timers = fakeTimers();
  let t = 10_000_000;
  let seen = false;
  const checked = [];
  const p = createStoreRefreshPort({ show: SHOW, mode: MODES.ON, exec: (cmd, args) => { calls.push(args.at(-1)); return ''; }, now: () => t, setTimer: timers.setTimer, log: (m) => logs.push(m), checkLive: async (urls) => { checked.push(urls); return seen; } });
  assert.equal((await p.refresh({ expectedUrls: [ONE] })).dispatched, true);
  assert.equal(timers.q.length, 1);
  assert.equal(timers.q[0].ms, WATCHDOG_MS);
  assert.equal(WATCHDOG_MS, 15 * 60 * 1000);
  await timers.fire(WATCHDOG_MS);
  assert.deepEqual(checked, [[ONE]]);
  assert.deepEqual(calls, ['write=true', 'write=true'], 'one re-dispatch, past the coalescing gap');
  assert.equal(p.stats().watchdogRedispatched, 1);
  assert.ok(logs.some((m) => m.startsWith('::warning::') && m.includes('re-dispatching once')));
  assert.equal(timers.q.length, 0, 'the re-dispatch arms no further watchdog: never a loop');
  // Seen in time: nothing more.
  t += 60_000;
  seen = true;
  await p.refresh({ expectedUrls: [TWO] });
  await timers.fire(WATCHDOG_MS);
  assert.equal(calls.length, 3);
  assert.equal(p.stats().watchdogOk, 1);
});

test('watchdog: a newer dispatch supersedes the older timer; a probe that fails is not a miss; shadow never arms it', async () => {
  const calls = [];
  const timers = fakeTimers();
  let t = 20_000_000;
  const p = createStoreRefreshPort({ show: SHOW, mode: MODES.ON, exec: (cmd, args) => { calls.push(args.at(-1)); return ''; }, now: () => t, setTimer: timers.setTimer, checkLive: async () => false });
  await p.refresh({ expectedUrls: [ONE] });
  t += 60_000;
  await p.refresh({ expectedUrls: [ONE, TWO] });
  await timers.fire(WATCHDOG_MS);
  assert.equal(p.stats().watchdogRedispatched, 1, 'only the latest dispatch\'s timer acts');
  assert.equal(calls.length, 3);

  const err = fakeTimers();
  const q = createStoreRefreshPort({ show: SHOW, mode: MODES.ON, exec: () => '', now: () => t, setTimer: err.setTimer, checkLive: async () => { throw new Error('HTTP 503'); } });
  await q.refresh({ expectedUrls: [ONE] });
  await err.fire(WATCHDOG_MS);
  assert.equal(q.stats().watchdogRedispatched, 0, 'an unreachable page says nothing about the store');

  const sh = fakeTimers();
  const s = createStoreRefreshPort({ show: SHOW, mode: MODES.SHADOW, exec: () => '', now: () => t, setTimer: sh.setTimer, checkLive: async () => false });
  await s.refresh({ expectedUrls: [ONE] });
  assert.equal(sh.q.length, 0, 'shadow writes nothing, so there is nothing to watch');
});

function storeFetch({ pageUrls = [], rows = [], hash = 'abc123', pageStatus = 200 } = {}) {
  const hits = [];
  const fetchImpl = async (url) => {
    hits.push(url);
    if (/\/reviews\.json\?/.test(url)) return { ok: true, status: 200, headers: { get: (h) => (h === 'x-show-refresh-hash' ? hash : null) }, json: async () => rows.map((u) => ({ url: u })) };
    const html = `<html><a href="${pageUrls[0] || ''}">r</a><script>self.__next_f.push(["${(pageUrls[1] || '').replace(/\//g, '\\/')}"])</script></html>`;
    return { ok: pageStatus === 200, status: pageStatus, text: async () => html };
  };
  return { fetchImpl, hits };
}

test('fetchStoreLiveFrom: reads review URLs from the show page and its reviews.json, and says whether the store served it', async () => {
  const f = storeFetch({ pageUrls: [ONE, TWO], rows: [], hash: 'deadbeef' });
  const probe = publish.fetchStoreLiveFrom('https://example.test/', { fetchImpl: f.fetchImpl });
  const st = await probe('test-show');
  assert.ok(st.urls.has(canonicalUrl(ONE)) && st.urls.has(canonicalUrl(TWO)), 'plain and JSON-escaped URLs are both read');
  assert.equal(st.via, 'store');
  assert.ok(f.hits[0].startsWith('https://example.test/show/test-show?cb='));
  assert.equal((await publish.fetchStoreLiveFrom('https://x.test', { fetchImpl: storeFetch({ rows: [ONE], hash: 'base' }).fetchImpl })('s')).via, 'build');
  assert.ok((await publish.fetchStoreLiveFrom('https://x.test', { fetchImpl: storeFetch({ rows: [ONE], hash: 'base' }).fetchImpl })('s')).urls.has(canonicalUrl(ONE)), 'rows past the first five come from reviews.json');
  await assert.rejects(publish.fetchStoreLiveFrom('https://x.test', { fetchImpl: storeFetch({ pageStatus: 500 }).fetchImpl })('s'), /HTTP 500/);
  await assert.rejects(publish.fetchStoreLiveFrom('https://x.test', { fetchImpl: f.fetchImpl })('../etc'), /bad slug/);
});

test('publish: store-live is stamped when the store page carries the review, before the deploy shows it; the batch still waits for verified-live', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro8909-store-live-'));
  let polls = 0;
  let probes = 0;
  try {
    const row = { url: ONE, outletId: 'nytimes', outlet: 'The New York Times', criticName: 'Critic One', assignedScore: 70, publishDate: NIGHT, showId: SHOW,
      productionVerified: trust.PRODUCTION_VERIFIED, [trust.PROVENANCE_KEY]: { show: SHOW, night: NIGHT, source: 'aggregator', seenAt: new Date().toISOString() } };
    let doc = { reviews: [] };
    const res = await publish.publishLaneReviews({
      show: SHOW, showRecord: { id: SHOW, title: 'Test Show', openingDate: NIGHT }, night: NIGHT, openingDate: NIGHT, rows: [{ key: ONE, row }], ledgerDir: dir, dryRun: true, pollMs: 1, timeoutMs: 5000,
      ports: {
        updateReviews: async (fn) => { const out = fn(doc); doc = out.doc; return out; },
        regenShow: async () => ({}),
        deploy: async () => {},
        fetchLiveShow: async () => { polls++; return { rv: polls > 4 ? doc.reviews.map((r) => ({ u: r.url })) : [] }; },
        fetchStoreLive: async (s) => { assert.equal(s, SHOW); probes++; return { via: 'store', urls: new Set(probes > 1 ? [canonicalUrl(ONE)] : []) }; },
      },
    });
    assert.deepEqual(res.storeLive, [ONE]);
    assert.deepEqual(res.verified, [ONE]);
    const { events } = ledger.readLedger(dir, SHOW, NIGHT);
    const stages = events.filter((e) => e.reviewKey === ONE).map((e) => e.stage);
    assert.ok(stages.indexOf('store-live') > -1 && stages.indexOf('store-live') < stages.indexOf('verified-live'), stages.join(','));
    assert.deepEqual(events.find((e) => e.stage === 'store-live').meta, { via: 'store' });
    assert.ok(probes <= 2, 'the probe stops once every new review was seen');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('publish: without a store probe port (off, shadow) the batch logs no store-live', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro8909-no-store-'));
  try {
    const row = { url: ONE, outletId: 'nytimes', outlet: 'The New York Times', criticName: 'Critic One', assignedScore: 70, publishDate: NIGHT, showId: SHOW,
      productionVerified: trust.PRODUCTION_VERIFIED, [trust.PROVENANCE_KEY]: { show: SHOW, night: NIGHT, source: 'aggregator', seenAt: new Date().toISOString() } };
    let doc = { reviews: [] };
    const res = await publish.publishLaneReviews({
      show: SHOW, showRecord: { id: SHOW, title: 'Test Show', openingDate: NIGHT }, night: NIGHT, openingDate: NIGHT, rows: [{ key: ONE, row }], ledgerDir: dir, dryRun: true, pollMs: 1, timeoutMs: 5000,
      ports: { updateReviews: async (fn) => { const out = fn(doc); doc = out.doc; return out; }, regenShow: async () => ({}), deploy: async () => {}, fetchLiveShow: async () => ({ rv: doc.reviews.map((r) => ({ u: r.url })) }) },
    });
    assert.deepEqual(res.storeLive, []);
    assert.equal(ledger.readLedger(dir, SHOW, NIGHT).events.some((e) => e.stage === 'store-live'), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('real ports: the store probe exists only in mode on with a deploy dispatcher, and deploy passes its batch to the port', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'bro8909-ports-'));
  fs.mkdirSync(path.join(repo, 'data'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'data', 'shows.json'), JSON.stringify({ shows: [{ id: SHOW, slug: 'test-show', category: 'broadway' }] }));
  fs.writeFileSync(path.join(repo, 'data', 'reviews.json'), JSON.stringify({ reviews: [] }));
  try {
    assert.equal(laneShowSlug(SHOW, repo), 'test-show');
    assert.equal(laneShowSlug('nope-2026', repo), null);
    const gh = [];
    const exec = (cmd, args) => { gh.push(args); return ''; };
    const f = storeFetch({ pageUrls: [ONE], hash: 'cafe' });
    const mk = (mode, extra = {}) => createRealPublishPorts({ show: SHOW, repoDir: repo, coreDir: repo, holder: 'h', exec, fetchImpl: f.fetchImpl, baseUrl: 'https://example.test',
      env: { OPENING_NIGHT_LANE_STORE_REFRESH: mode }, dispatchDeploy: async () => ({ ok: true }), page: async () => {}, night: NIGHT, sleep: async () => {}, ...extra });
    const on = mk('on');
    assert.equal(typeof on.fetchStoreLive, 'function');
    const st = await on.fetchStoreLive(SHOW);
    assert.ok(st.urls.has(canonicalUrl(ONE)));
    assert.equal(st.via, 'store');
    await assert.rejects(on.fetchStoreLive('other-show-2026'), /not this lane's show/);
    assert.equal(mk('shadow').fetchStoreLive, undefined);
    assert.equal(mk('off').fetchStoreLive, undefined);
    // A removal-only batch never asks the publisher.
    const before = gh.filter((a) => a.includes('publish-show-refresh.yml')).length;
    on.deploy({ show: SHOW, night: NIGHT, expectedUrls: [], absentUrls: [TWO] });
    await on.settleStoreRefresh();
    assert.equal(gh.filter((a) => a.includes('publish-show-refresh.yml')).length, before);
    on.deploy({ show: SHOW, night: NIGHT, expectedUrls: [ONE] });
    await on.settleStoreRefresh();
    assert.equal(gh.filter((a) => a.includes('publish-show-refresh.yml') && a.includes('write=true')).length, before + 1);
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

// Ship-check review (BRO-8909): Codex and the Claude reviewer both found these.
test('publish: a probe that sees the review via the build (deploy) or with no provenance never stamps store-live', async () => {
  for (const via of ['build', 'unknown']) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `bro8909-via-${via}-`));
    try {
      const row = { url: ONE, outletId: 'nytimes', outlet: 'The New York Times', criticName: 'Critic One', assignedScore: 70, publishDate: NIGHT, showId: SHOW,
        productionVerified: trust.PRODUCTION_VERIFIED, [trust.PROVENANCE_KEY]: { show: SHOW, night: NIGHT, source: 'aggregator', seenAt: new Date().toISOString() } };
      let doc = { reviews: [] };
      let polls = 0;
      const res = await publish.publishLaneReviews({
        show: SHOW, showRecord: { id: SHOW, title: 'Test Show', openingDate: NIGHT }, night: NIGHT, openingDate: NIGHT, rows: [{ key: ONE, row }], ledgerDir: dir, dryRun: true, pollMs: 1, timeoutMs: 5000,
        ports: {
          updateReviews: async (fn) => { const out = fn(doc); doc = out.doc; return out; }, regenShow: async () => ({}), deploy: async () => {},
          fetchLiveShow: async () => { polls++; return { rv: polls > 3 ? doc.reviews.map((r) => ({ u: r.url })) : [] }; },
          fetchStoreLive: async () => ({ via, urls: new Set([canonicalUrl(ONE)]) }),
        },
      });
      assert.deepEqual(res.storeLive, [], via);
      assert.deepEqual(res.verified, [ONE], via);
      assert.equal(ledger.readLedger(dir, SHOW, NIGHT).events.some((e) => e.stage === 'store-live'), false, via);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
});

test('fetchStoreLiveFrom: both probe requests carry an abort signal so a stalled response cannot hold the verify loop', async () => {
  const signals = [];
  const fetchImpl = async (url, opts) => { signals.push(opts && opts.signal); return url.includes('reviews.json')
    ? { ok: true, headers: { get: () => 'abc' }, json: async () => [] } : { ok: true, text: async () => '' }; };
  await publish.fetchStoreLiveFrom('https://x.test', { fetchImpl, timeoutMs: 1000 })('s');
  assert.equal(signals.length, 2);
  for (const s of signals) assert.ok(s && typeof s.aborted === 'boolean', 'an AbortSignal is passed');
});

test('coalescing: the trailing dispatch carries every coalesced batch, and the watchdog checks all URLs any write promised', async () => {
  assert.deepEqual(mergeArgs({}, {}), {});
  assert.deepEqual(mergeArgs({ expectedUrls: [ONE] }, { expectedUrls: [ONE, TWO], absentUrls: [] }), { expectedUrls: [ONE, TWO], absentUrls: [] });
  const timers = fakeTimers();
  let t = 50_000_000;
  const checked = [];
  const calls = [];
  const p = createStoreRefreshPort({ show: SHOW, mode: MODES.ON, exec: (cmd, args) => { calls.push(args.at(-1)); return ''; }, now: () => t, setTimer: timers.setTimer, checkLive: async (urls) => { checked.push([...urls].sort()); return false; } });
  const THREE = 'https://www.vulture.com/article/test-show-review.html';
  assert.equal((await p.refresh({ expectedUrls: [ONE] })).dispatched, true);
  t += 1000;
  assert.equal((await p.refresh({ expectedUrls: [TWO] })).reason, 'coalesced');
  assert.equal((await p.refresh({ expectedUrls: [THREE] })).reason, 'coalesced');
  const trailing = timers.q.find((x) => x.ms !== WATCHDOG_MS);
  assert.ok(trailing && trailing.ms <= MIN_GAP_MS + 1000, 'one trailing ask queued');
  assert.equal(timers.q.filter((x) => x.ms !== WATCHDOG_MS).length, 1, 'only one trailing ask for both coalesced batches');
  t += MIN_GAP_MS;
  timers.q.splice(timers.q.indexOf(trailing), 1);
  await trailing.fn();
  await new Promise((r) => setTimeout(r, 10)); // the trailing refresh is fire-and-forget
  assert.equal(calls.length, 2, 'first dispatch plus the trailing one');
  await timers.fire(WATCHDOG_MS);
  assert.deepEqual(checked, [[ONE, TWO, THREE].sort()], 'the superseding watchdog still watches the first dispatch URL and both coalesced batches');
});
