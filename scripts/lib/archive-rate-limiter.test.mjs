// BRO-8826: shared cross-process archive limiter. Red before (module absent), green after.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const RL = require('./archive-rate-limiter.js');
const UFC = require('./url-find-failure-class.js');
const RE = require('./gap-route-exhaustion.js');
const LIB = path.resolve(path.dirname(new URL(import.meta.url).pathname), 'archive-rate-limiter.js');

function child(code, env) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ['-e', code], { env: { ...process.env, ...env, LIB } });
    let out = ''; let err = '';
    p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err += d; });
    p.on('close', (c) => (c === 0 ? resolve(out.trim()) : reject(new Error(`child exit ${c}: ${err}`))));
  });
}

test('two processes sharing the limiter never take slots closer than the gap', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'arl-'));
  try {
    const env = { ARCHIVE_RATE_DIR: dir, ARCHIVE_RATE_WAYBACK_GAP_MS: '150' };
    const code = `const RL=require(process.env.LIB);(async()=>{const o=[];for(let i=0;i<6;i++){const g=await RL.acquire('web.archive.org');o.push([g.slotMs,Date.now()]);}console.log(JSON.stringify(o));})()`;
    const [a, b] = (await Promise.all([child(code, env), child(code, env)])).map((x) => JSON.parse(x));
    const slots = [...a, ...b].map((x) => x[0]).sort((x, y) => x - y);
    assert.equal(slots.length, 12);
    for (let i = 1; i < slots.length; i++) assert.ok(slots[i] - slots[i - 1] >= 150, `slots ${i - 1},${i} only ${slots[i] - slots[i - 1]}ms apart`);
    for (const [slot, at] of [...a, ...b]) assert.ok(at >= slot - 2, 'request issued before its slot');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a backoff written by one process is honored by another', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'arl-'));
  try {
    const env = { ARCHIVE_RATE_DIR: dir, ARCHIVE_RATE_WAYBACK_GAP_MS: '10', ARCHIVE_RATE_BACKOFF_BASE_MS: '400' };
    const a = JSON.parse(await child(`const RL=require(process.env.LIB);(async()=>{const t=Date.now();const b=await RL.reportFailure('web.archive.org');console.log(JSON.stringify({t,b}));})()`, env));
    const b = JSON.parse(await child(`const RL=require(process.env.LIB);(async()=>{const g=await RL.acquire('web.archive.org');console.log(JSON.stringify({slot:g.slotMs,at:Date.now()}));})()`, env));
    assert.equal(a.b.backoffMs, 400);
    assert.ok(b.at >= a.b.untilMs - 2, `second process went ${a.b.untilMs - b.at}ms early`);
    // a second failure after the window doubles; one inside it does not
    const inside = await RL.reportFailure('web.archive.org', { dir, env, now: () => a.b.untilMs - 100 });
    assert.equal(inside.backoffMs, 400);
    const after = await RL.reportFailure('web.archive.org', { dir, env, now: () => a.b.untilMs + 1 });
    assert.equal(after.backoffMs, 800);
    // capped at the max
    let t = after.untilMs; let last = after;
    for (let i = 0; i < 12; i++) { last = await RL.reportFailure('web.archive.org', { dir, env: { ...env, ARCHIVE_RATE_BACKOFF_MAX_MS: '1000' }, now: () => t + 1 }); t = last.untilMs; }
    assert.equal(last.backoffMs, 1000);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a wait longer than maxWaitMs is refused without reserving a slot (budget-safe)', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'arl-'));
  try {
    const env = { ARCHIVE_RATE_BACKOFF_BASE_MS: '60000' };
    await RL.reportFailure('web.archive.org', { dir, env });
    await assert.rejects(RL.acquire('web.archive.org', { dir, env, maxWaitMs: 1000 }), (e) => e.waitTooLong && e.rateLimited && e.kind === 'rate_limited');
    const st = JSON.parse(readFileSync(path.join(dir, 'web.archive.org.json'), 'utf8'));
    assert.ok(st.nextSlotMs <= st.backoffUntilMs + 1, 'a refused acquire must not push the shared slot');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('ECONNREFUSED / ECONNRESET / 503 from web.archive.org are rate_limited: never down, blocked_us, or unavailable', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'arl-'));
  try {
    const lim = { dir, env: { ARCHIVE_RATE_WAYBACK_GAP_MS: '0', ARCHIVE_RATE_BACKOFF_BASE_MS: '50' }, sleep: async () => {} };
    const refused = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) });
    const reset = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) });
    const url = 'https://web.archive.org/cdx/search/cdx?url=example.com&limit=1';
    for (const fetchImpl of [async () => { throw refused; }, async () => { throw reset; }, async () => ({ status: 503, ok: false })]) {
      let e;
      try { await RL.rateLimitedFetch(url, {}, { fetchImpl, ...lim, env: { ...lim.env, ARCHIVE_RATE_BACKOFF_BASE_MS: '1' } }); } catch (x) { e = x; }
      assert.ok(e && e.rateLimited, 'typed rate_limited');
      assert.equal(UFC.classifyLocal(e).cls, 'rate_limited');
      assert.equal(UFC.classifyLocal(e).needsConfirm, false);
      assert.equal(UFC.failureClassFromError(`[index_down_this_run] WAYBACK_CDX ${e.message}`), 'rate_limited');
      // the nightly's route-exhaustion never counts it
      for (const err of [e.message, `[index_down_this_run] WAYBACK_CDX ${UFC.classTag('rate_limited')}${e.message}`]) assert.equal(RE.indexLookupFailed('error', err), null, err);
    }
    // the same symptom on an ungoverned host is left alone
    await assert.rejects(RL.rateLimitedFetch('https://example.com/x', {}, { fetchImpl: async () => { throw refused; }, ...lim }), (e) => !e.rateLimited);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('BRO-8880: a 503 on a Wayback prefix scan is that query (no shared backoff); exact-lookup 503 and prefix 429 still back off', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'arl-'));
  try {
    const lim = { dir, env: { ARCHIVE_RATE_WAYBACK_GAP_MS: '0', ARCHIVE_RATE_BACKOFF_BASE_MS: '60000' }, sleep: async () => {} };
    const state = () => (existsSync(path.join(dir, 'web.archive.org.json')) ? JSON.parse(readFileSync(path.join(dir, 'web.archive.org.json'), 'utf8')) : {});
    const prefix = 'https://web.archive.org/cdx/search/cdx?url=variety.com/2018/&matchType=prefix&from=2018&to=2019&limit=50';
    const r = await RL.rateLimitedFetch(prefix, {}, { fetchImpl: async () => ({ status: 503, ok: false }), ...lim });
    assert.equal(r.status, 503, 'returned to the caller as a plain failed query');
    assert.ok(!(state().backoffUntilMs > Date.now()), 'no shared backoff');
    assert.equal(RL.isPerQueryOverload(prefix, 503, RL.WAYBACK), true);
    assert.equal(RL.isPerQueryOverload(prefix, 429, RL.WAYBACK), false);
    assert.equal(RL.isPerQueryOverload('https://web.archive.org/cdx/search/cdx?url=variety.com/x&limit=1', 503, RL.WAYBACK), false);
    assert.equal(RL.isPerQueryOverload(prefix.replace('web.archive.org', 'data.commoncrawl.org'), 503, RL.CC_DATA), false);
    await assert.rejects(RL.rateLimitedFetch(prefix, {}, { fetchImpl: async () => ({ status: 429, ok: false }), ...lim }), (e) => e.rateLimited);
    assert.ok(state().backoffUntilMs > Date.now(), 'a 429 still starts the shared backoff');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('governedHost covers the three archive hosts only', () => {
  assert.equal(RL.governedHost('https://web.archive.org/cdx/search/cdx?x=1'), 'web.archive.org');
  assert.equal(RL.governedHost('https://data.commoncrawl.org/cc-index/x'), 'data.commoncrawl.org');
  assert.equal(RL.governedHost('https://index.commoncrawl.org/CC-MAIN-2019-04-index'), 'index.commoncrawl.org');
  assert.equal(RL.governedHost('https://www.nytimes.com/'), null);
});

test('cluster.idx cache: downloaded once under a lock, size-checked, atomic', async () => {
  const Z = require('./cc-zipnum-index.js');
  const dir = mkdtempSync(path.join(tmpdir(), 'idx-'));
  try {
    const body = Buffer.from('com,example)/ 20190101000000\tcdx-00000.gz\t0\t10\t1\n');
    let calls = 0;
    const mk = (b, len) => async () => { calls++; await new Promise((r) => setTimeout(r, 80)); return new Response(b, { status: 200, headers: { 'content-length': String(len) } }); };
    // truncated download (content-length says more) is never promoted
    assert.equal(await Z.ensureClusterIdx('CC-MAIN-2019-04', { idxDir: dir, minFreeBytes: 0, fetchImpl: mk(body, body.length + 5), waitMs: 500, pollMs: 10 }), null);
    assert.equal(existsSync(path.join(dir, 'CC-MAIN-2019-04.idx')), false);
    calls = 0;
    const got = await Promise.all([1, 2, 3, 4].map(() => Z.ensureClusterIdx('CC-MAIN-2019-04', { idxDir: dir, minFreeBytes: 0, fetchImpl: mk(body, body.length), pollMs: 10 })));
    assert.equal(new Set(got).size, 1);
    assert.equal(readFileSync(got[0]).length, body.length);
    assert.equal(calls, 1, '4 concurrent callers must download once');
    const r = Z.makeLocalChunkReader(got[0]);
    assert.equal(await r.size(), body.length);
    assert.match(await r.chunk(0), /^com,example\)/);
    r.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('fetchIndexWithRetry: rate_limited never touches the breaker; a wait too long for the budget ends as out of time', async () => {
  const UF = require('./gap-url-find.js');
  const breaker = {};
  let calls = 0;
  const rl = () => Object.assign(new Error('rate_limited: web.archive.org ECONNREFUSED (shared backoff 60s)'), { rateLimited: true, kind: 'rate_limited', status: 429 });
  UF.resetIndexPacing();
  await assert.rejects(UF.fetchIndexWithRetry('https://web.archive.org/cdx/x', { fetchText: async () => { calls++; throw rl(); }, indexBreaker: breaker }, { method: 'WAYBACK_CDX', sleep: async () => {}, tries: 4 }), (e) => e.rateLimited && !e.indexDown);
  assert.equal(calls, 4, 'retried after the shared backoff');
  assert.equal(breaker.WAYBACK_CDX || 0, 0, 'breaker untouched');
  UF.resetIndexPacing();
  await assert.rejects(UF.fetchIndexWithRetry('https://web.archive.org/cdx/x', { fetchText: async () => { throw Object.assign(rl(), { waitTooLong: true }); }, indexBreaker: breaker }, { method: 'WAYBACK_CDX', sleep: async () => {}, deadlineMs: Date.now() + 60000 }), (e) => e.timeBudget);
  assert.equal(breaker.WAYBACK_CDX || 0, 0);
});

test('index.commoncrawl.org refusals pass through untyped (the file-route fallback owns them)', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'arl-'));
  try {
    const refused = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('x'), { code: 'ECONNREFUSED' }) });
    await assert.rejects(RL.rateLimitedFetch('https://index.commoncrawl.org/q', {}, { fetchImpl: async () => { throw refused; }, dir, env: { ARCHIVE_RATE_CC_INDEX_GAP_MS: '0' } }), (e) => e === refused);
    assert.equal(existsSync(path.join(dir, 'index.commoncrawl.org.json')) && JSON.parse(readFileSync(path.join(dir, 'index.commoncrawl.org.json'), 'utf8')).backoffMs, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('cluster.idx cache refuses to download when free disk is below the floor (falls back to range reads)', async () => {
  const Z = require('./cc-zipnum-index.js');
  const dir = mkdtempSync(path.join(tmpdir(), 'idx-'));
  try {
    let calls = 0;
    const got = await Z.ensureClusterIdx('CC-MAIN-2019-04', { idxDir: dir, minFreeBytes: Number.MAX_SAFE_INTEGER, fetchImpl: async () => { calls++; return new Response('x'); } });
    assert.equal(got, null); assert.equal(calls, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// BRO-8826 (2026-12-10): web.archive.org refused this Mac's network for days (direct 503 "Temporarily Offline", proxy 200);
// the 4-shard sweep answered WAYBACK_CDX on 10/274 reviews. A refused high-priority exact lookup now goes through a capped proxy lane.
const EXACT = 'https://web.archive.org/cdx/search/cdx?url=nytimes.com%2F2014%2F04%2F04%2Ftheater%2Fx.html&fl=original,timestamp,statuscode&limit=5';
const PREFIX = 'https://web.archive.org/cdx/search/cdx?url=nytimes.com%2F2014%2F04%2F&matchType=prefix&limit=100';

test('proxy lane applies only to high-priority Wayback exact index lookups, and is capped/off by env', () => {
  assert.equal(RL.proxyLaneApplies(EXACT, { env: {} }), true);
  assert.equal(RL.proxyLaneApplies('https://archive.org/wayback/available?url=x.com', { env: {} }), true);
  assert.equal(RL.proxyLaneApplies(PREFIX, { env: {} }), false, 'prefix scans stay on the slow lane');
  assert.equal(RL.proxyLaneApplies(EXACT, { priority: 'low', env: {} }), false);
  assert.equal(RL.proxyLaneApplies(EXACT, { priority: 'normal', env: {} }), false, 'the prefix lane run in a gap is not a driver');
  assert.equal(RL.proxyLaneApplies('https://web.archive.org/web/2014id_/http://x.com/', { env: {} }), false, 'snapshots are not index queries');
  assert.equal(RL.proxyLaneApplies('https://data.commoncrawl.org/cc-index/x', { env: {} }), false);
  assert.equal(RL.proxyLaneApplies(EXACT, { env: { ARCHIVE_PROXY_DAILY_CAP: '0' } }), false);
  assert.equal(RL.proxyDailyCap({}), RL.PROXY_DAILY_CAP_DEFAULT);
  assert.equal(RL.proxyDailyCap({ ARCHIVE_PROXY_DAILY_CAP: 'junk' }), RL.PROXY_DAILY_CAP_DEFAULT);
});

test('proxy lane budget is shared across processes and resets each UTC day', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'arl-'));
  try {
    const env = { ARCHIVE_RATE_DIR: dir, ARCHIVE_PROXY_DAILY_CAP: '5' };
    const code = `const RL=require(process.env.LIB);(async()=>{let ok=0;for(let i=0;i<4;i++){if((await RL.takeProxyBudget('web.archive.org')).ok)ok++;}console.log(ok);})()`;
    const oks = (await Promise.all([child(code, env), child(code, env)])).map(Number);
    assert.equal(oks[0] + oks[1], 5, `8 asks against a cap of 5 granted ${oks}`);
    const day2 = Date.parse('2099-01-02T00:00:01Z');
    assert.equal((await RL.takeProxyBudget('web.archive.org', { dir, env, now: () => day2 })).ok, true, 'a new UTC day starts a fresh budget');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('proxyIndexFetch retries once on an uncharged HTTP 500 (BRO-9196): own cap slot, never on CC or other errors, scraper wires onSbError', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'arl-'));
  try {
    const env = { ARCHIVE_PROXY_DAILY_CAP: '10' };
    const used = () => JSON.parse(readFileSync(path.join(dir, 'web.archive.org.proxy.json'), 'utf8')).used;
    const direct = RL.rateLimitedError('web.archive.org', 'HTTP 503');
    let n = 0;
    const flaky = async (u, o) => { n++; if (n === 1) { o.onSbError({ statusCode: 500 }); return null; } return { content: 'com,nytimes)/x 200\n' }; };
    assert.match(await RL.proxyIndexFetch(EXACT, direct, { fetchViaProxy: flaky, dir, env }), / 200\n$/);
    assert.equal(n, 2, 'one retry after the 500');
    assert.equal(used(), 2, 'the retry takes its own cap slot');
    n = 0;
    const always500 = async (u, o) => { n++; o.onSbError({ statusCode: 500 }); return null; };
    await assert.rejects(RL.proxyIndexFetch(EXACT, direct, { fetchViaProxy: always500, dir, env }), /returned nothing/);
    assert.equal(n, 2, 'retried once only');
    n = 0;
    const err429 = async (u, o) => { n++; o.onSbError({ statusCode: 429 }); return null; };
    await assert.rejects(RL.proxyIndexFetch(EXACT, direct, { fetchViaProxy: err429, dir, env }), /returned nothing/);
    assert.equal(n, 1, 'other statuses are not retried');
    n = 0;
    await assert.rejects(RL.proxyIndexFetch(EXACT, direct, { host: RL.CC_INDEX, fetchViaProxy: always500, dir: dir + '-c', env }), /returned nothing/);
    assert.equal(n, 1, 'Common Crawl lane never retries (a 500 may be the origin\'s)');
    const skipSecond = async (u, o) => { n++; if (n === 1) { o.onSbError({ statusCode: 500 }); return null; } o.onSkip('sb-host-cooldown'); return null; };
    n = 0;
    await assert.rejects(RL.proxyIndexFetch(EXACT, direct, { fetchViaProxy: skipSecond, dir, env }), (e) => e.proxyCharged === true && /skipped on retry/.test(e.message));
    assert.match(readFileSync(new URL('./scraper.js', import.meta.url), 'utf8'), /options\.onSbError\(error\)/, 'fetchWithScrapingBee must call the hook the retry depends on');
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(dir + '-c', { recursive: true, force: true }); }
});

test('proxyIndexFetch returns the proxied body; skip (refunded), error, non-200, timeout, short budget or spent cap keep the direct error', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'arl-'));
  try {
    const env = { ARCHIVE_PROXY_DAILY_CAP: '3' };
    const used = () => JSON.parse(readFileSync(path.join(dir, 'web.archive.org.proxy.json'), 'utf8')).used;
    const direct = RL.rateLimitedError('web.archive.org', 'HTTP 503');
    const calls = [];
    const ok = async (u, o) => { calls.push([u, o.renderJs]); return { content: 'com,nytimes)/x 20140404 http://x 200\n' }; };
    assert.match(await RL.proxyIndexFetch(EXACT, direct, { fetchViaProxy: ok, dir, env }), / 200\n$/);
    assert.deepEqual(calls[0], [EXACT, false], 'asked once, no JS (1 credit)');
    assert.equal(used(), 1);
    // a skip made no request: its slot is given back
    await assert.rejects(RL.proxyIndexFetch(EXACT, direct, { fetchViaProxy: async (u, o) => { o.onSkip('sb-breaker'); return null; }, dir, env }), (e) => e.kind === 'proxy_unavailable' && e.direct === direct && /sb-breaker/.test(e.message));
    assert.equal(used(), 1, 'skipped call refunded');
    // a request that was made keeps its slot, whatever it answered
    await assert.rejects(RL.proxyIndexFetch(EXACT, direct, { fetchViaProxy: async () => ({ content: '<html>err</html>', status: 403 }), dir, env }), /returned nothing/); // BRO-9244: a 5xx now gets one retry (tested below)
    await assert.rejects(RL.proxyIndexFetch(EXACT, direct, { fetchViaProxy: async () => { throw new Error('boom'); }, dir, env }), /returned nothing/);
    assert.equal(used(), 3);
    await assert.rejects(RL.proxyIndexFetch(EXACT, direct, { fetchViaProxy: ok, dir, env }), /daily cap 3\/3/);
    await assert.rejects(RL.proxyIndexFetch(EXACT, direct, { fetchViaProxy: undefined, dir, env }), /no proxy/);
    const env2 = { ARCHIVE_PROXY_DAILY_CAP: '10' };
    await assert.rejects(RL.proxyIndexFetch(EXACT, direct, { fetchViaProxy: ok, timeoutMs: RL.PROXY_MIN_MS - 1, dir: dir + '-b', env: env2 }), /left/);
    await assert.rejects(RL.proxyIndexFetch(EXACT, direct, { fetchViaProxy: () => new Promise((r) => { setTimeout(() => r({ content: 'late' }), RL.PROXY_MIN_MS + 4000).unref(); }), timeoutMs: RL.PROXY_MIN_MS, dir: dir + '-b', env: env2 }), /slower than/);
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(dir + '-b', { recursive: true, force: true }); }
});

test('gap-url-find fetchText: a refused high-priority Wayback lookup answers through the proxy; the prefix lane does not', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'arl-'));
  const prev = { d: process.env.ARCHIVE_RATE_DIR, c: process.env.ARCHIVE_PROXY_DAILY_CAP };
  const scraper = require('./scraper.js');
  const realSb = scraper.fetchWithScrapingBee;
  try {
    process.env.ARCHIVE_RATE_DIR = dir; process.env.ARCHIVE_PROXY_DAILY_CAP = '10';
    // web.archive.org in a 10-minute shared backoff: a short-budget call is refused without any network request.
    writeFileSync(path.join(dir, 'web.archive.org.json'), JSON.stringify({ nextSlotMs: Date.now() + 600000, backoffUntilMs: Date.now() + 600000, backoffMs: 600000 }));
    const seen = [];
    scraper.fetchWithScrapingBee = async (u) => { seen.push(u); return { content: 'com,nytimes)/x 20140404120000 http://x 200\n' }; };
    const { defaultDeps } = require('./gap-url-find.js');
    const { fetchText } = defaultDeps();
    const body = await fetchText(EXACT, { maxWaitMs: 1000, timeoutMs: 20000 });
    assert.match(body, / 200\n$/);
    assert.deepEqual(seen, [EXACT]);
    await assert.rejects(fetchText(EXACT, { maxWaitMs: 1000, timeoutMs: 20000, priority: 'low' }), (e) => e.rateLimited === true);
    await assert.rejects(fetchText(PREFIX, { maxWaitMs: 1000, timeoutMs: 20000 }), (e) => e.rateLimited === true);
    assert.equal(seen.length, 1, 'the prefix lane and prefix scans never paid for the proxy');
    // proxy skipped (SB breaker): the direct rate_limited error stands, so callers keep reading it as pacing.
    scraper.fetchWithScrapingBee = async (u, o) => { o.onSkip('sb-breaker'); return null; };
    await assert.rejects(fetchText(EXACT, { maxWaitMs: 1000, timeoutMs: 20000 }), (e) => e.rateLimited === true);
  } finally {
    scraper.fetchWithScrapingBee = realSb;
    if (prev.d === undefined) delete process.env.ARCHIVE_RATE_DIR; else process.env.ARCHIVE_RATE_DIR = prev.d;
    if (prev.c === undefined) delete process.env.ARCHIVE_PROXY_DAILY_CAP; else process.env.ARCHIVE_PROXY_DAILY_CAP = prev.c;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('fetchIndexWithRetry: a proxy miss is not retried (one paid try per query); a proxied answer resets nothing it should not', async () => {
  const { fetchIndexWithRetry } = require('./gap-url-find.js');
  let n = 0;
  const miss = Object.assign(RL.rateLimitedError('web.archive.org', 'HTTP 503'), { proxyTried: true });
  const deps = { indexBreaker: {}, fetchText: async () => { n++; throw miss; } };
  await assert.rejects(fetchIndexWithRetry(EXACT, deps, { method: 'WAYBACK_CDX', sleep: async () => {} }), (e) => e === miss);
  assert.equal(n, 1, 'asked once, not INDEX_TRIES times');
  assert.equal(deps.indexBreaker.WAYBACK_CDX || 0, 0, 'a proxy miss is pacing, never index trouble');
  // without proxyTried a plain rate_limited refusal still retries (unchanged)
  let m = 0;
  const deps2 = { indexBreaker: {}, fetchText: async () => { m++; if (m < 2) throw RL.rateLimitedError('web.archive.org', 'HTTP 503'); return 'ok'; } };
  assert.equal(await fetchIndexWithRetry(EXACT, deps2, { method: 'WAYBACK_CDX', sleep: async () => {} }), 'ok');
  assert.equal(m, 2);
});

test('BRO-9097: CC index proxy lane: own cap, body passes, only a "No Captures" 404 is empty, other 404s/collinfo 404 are misses', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'arl-cc-'));
  try {
    const env = { CC_PROXY_DAILY_CAP: '5', ARCHIVE_PROXY_DAILY_CAP: '0' };
    const Q = 'https://index.commoncrawl.org/CC-MAIN-2024-10-index?url=nytimes.com/2009/*&output=json';
    const COLL = 'https://index.commoncrawl.org/collinfo.json';
    assert.equal(RL.ccProxyApplies(Q, { env }), true, 'CC lane on even with the Wayback lane off');
    assert.equal(RL.ccProxyApplies(Q, { env: { CC_PROXY_DAILY_CAP: '0' } }), false);
    assert.equal(RL.ccProxyApplies('https://web.archive.org/cdx/search/cdx?url=x', { env }), false);
    assert.equal(RL.ccProxyApplies(Q, { env: { NODE_TEST_CONTEXT: 'child-v8' } }), false, 'off under node --test unless a test opts in');
    assert.equal(RL.ccProxyApplies(Q, { env: {} }), true, 'on by default outside tests');
    assert.equal(RL.proxyDailyCap({}, RL.CC_INDEX), RL.CC_PROXY_DAILY_CAP_DEFAULT);
    assert.equal(RL.proxyDailyCap({ CC_PROXY_DAILY_CAP: '9' }), RL.PROXY_DAILY_CAP_DEFAULT, 'Wayback cap ignores the CC env');
    const used = () => JSON.parse(readFileSync(path.join(dir, 'index.commoncrawl.org.proxy.json'), 'utf8')).used;
    const seen = [];
    const ok = async (u, o) => { seen.push(o); return { content: '{"url":"x"}\n' }; };
    assert.equal(await RL.proxyIndexFetch(Q, null, { host: RL.CC_INDEX, fetchViaProxy: ok, dir, env }), '{"url":"x"}\n');
    assert.equal(seen[0].transparentStatus, true, 'CC asks for the target status');
    assert.equal(seen[0].fallbackFrom, 'cc-index-proxy');
    assert.equal(used(), 1);
    assert.equal(existsSync(path.join(dir, 'web.archive.org.proxy.json')), false, 'Wayback budget untouched');
    const nf = (body) => async () => ({ content: '', status: 404, notFoundBody: body });
    await assert.rejects(RL.proxyIndexFetch(Q, null, { host: RL.CC_INDEX, fetchViaProxy: nf('{"message": "No Captures found for: x"}'), dir, env }), (e) => e.status === 404 && e.ccNoCaptures === true && e.proxyCharged === true);
    await assert.rejects(RL.proxyIndexFetch(Q, null, { host: RL.CC_INDEX, fetchViaProxy: nf('<html>Not Found</html>'), dir, env }), (e) => e.kind === 'proxy_unavailable' && e.status !== 404 && e.proxyCharged === true);
    await assert.rejects(RL.proxyIndexFetch(COLL, null, { host: RL.CC_INDEX, fetchViaProxy: nf('No Captures found'), dir, env }), (e) => e.kind === 'proxy_unavailable' && !e.ccNoCaptures);
    assert.equal(used(), 4);
    await assert.rejects(RL.proxyIndexFetch(Q, null, { host: RL.CC_INDEX, fetchViaProxy: async (u, o) => { o.onSkip('sb-budget'); return null; }, dir, env }), (e) => e.kind === 'proxy_unavailable' && !e.proxyCharged);
    assert.equal(used(), 4, 'skip refunded to the CC budget');
    await RL.proxyIndexFetch(Q, null, { host: RL.CC_INDEX, fetchViaProxy: ok, dir, env });
    await assert.rejects(RL.proxyIndexFetch(Q, null, { host: RL.CC_INDEX, fetchViaProxy: ok, dir, env }), (e) => /daily cap 5\/5/.test(e.message) && !e.proxyCharged);
    // a Wayback 404 through the proxy is still a plain miss (unchanged)
    await assert.rejects(RL.proxyIndexFetch(EXACT, null, { fetchViaProxy: nf('No Captures found'), dir, env: { ARCHIVE_PROXY_DAILY_CAP: '3' } }), (e) => e.kind === 'proxy_unavailable' && !e.ccNoCaptures);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// BRO-9244: Dec 12 the detached sweep spent the shared snapshot counter (1500/1500 by 03:37Z) and the 06:30Z nightly got
// 93/94 rate_limited. A tagged caller keeps its own counter; a release returns its slot to that counter only.
test('a tagged caller has its own proxy counter that an exhausted shared counter cannot refuse', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'arl-'));
  try {
    const day = new Date().toISOString().slice(0, 10);
    writeFileSync(path.join(dir, 'web.archive.org-snapshot.proxy.json'), JSON.stringify({ day, used: 1500 }));
    const shared = { ARCHIVE_RATE_DIR: dir };
    const nightly = { ARCHIVE_RATE_DIR: dir, ARCHIVE_PROXY_LANE_TAG: 'nightly' };
    assert.equal((await RL.takeProxyBudget(RL.WAYBACK_SNAPSHOT_LANE, { dir, env: shared })).ok, false, 'shared counter is spent');
    const got = await RL.takeProxyBudget(RL.WAYBACK_SNAPSHOT_LANE, { dir, env: nightly });
    assert.deepEqual([got.ok, got.used], [true, 1]);
    assert.equal(JSON.parse(readFileSync(path.join(dir, 'web.archive.org-snapshot.nightly.proxy.json'), 'utf8')).used, 1);
    // proxyIndexFetch end to end: the tagged caller reaches the proxy, and a skip releases the TAGGED slot.
    const body = await RL.proxyIndexFetch('https://web.archive.org/web/20100101000000/https://x.test/a', new Error('rl'), { dir, env: nightly, host: RL.WAYBACK_SNAPSHOT_LANE, timeoutMs: 10000, fetchViaProxy: async () => ({ content: 'ok-body', status: 200 }) });
    assert.equal(body, 'ok-body');
    await assert.rejects(RL.proxyIndexFetch('https://web.archive.org/web/20100101000000/https://x.test/b', new Error('rl'), { dir, env: nightly, host: RL.WAYBACK_SNAPSHOT_LANE, timeoutMs: 10000, fetchViaProxy: async (u, o) => { o.onSkip('budget'); return null; } }), /proxy skipped/);
    assert.equal(JSON.parse(readFileSync(path.join(dir, 'web.archive.org-snapshot.nightly.proxy.json'), 'utf8')).used, 2, 'skip gave its slot back to the tagged counter');
    assert.equal(JSON.parse(readFileSync(path.join(dir, 'web.archive.org-snapshot.proxy.json'), 'utf8')).used, 1500, 'shared counter untouched');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('lane tag sanitizes, and a tag that sanitizes to empty uses the shared counter', () => {
  assert.equal(RL.proxyLaneTag({ ARCHIVE_PROXY_LANE_TAG: 'Nightly' }), 'nightly');
  assert.equal(RL.proxyLaneTag({ ARCHIVE_PROXY_LANE_TAG: '../x y_z' }), 'xyz');
  assert.equal(RL.proxyLaneTag({ ARCHIVE_PROXY_LANE_TAG: 'a'.repeat(40) }).length, 24);
  assert.equal(RL.proxyBudgetKey('web.archive.org', { ARCHIVE_PROXY_LANE_TAG: '../_' }), 'web.archive.org.proxy');
  assert.equal(RL.proxyBudgetKey('web.archive.org', {}), 'web.archive.org.proxy');
  assert.equal(RL.proxyBudgetKey('web.archive.org', { ARCHIVE_PROXY_LANE_TAG: 'nightly' }), 'web.archive.org.nightly.proxy');
});

// BRO-9328: IA's answer for an excluded site (womanaroundtown.com, Dec 14 curl) is 403 with an EMPTY body: a refused route.
test('Wayback index proxy: a relayed 403 with an empty body is CDX HTTP 403 (indexRefused, charged, no retry); a bodied 403 is still a miss', async (t) => {
  const dir = require('./tmpdir-for-tests.js').makeTmpDir(t, 'arl-');
  const env = { ARCHIVE_RATE_DIR: dir, ARCHIVE_PROXY_DAILY_CAP: '5' };
  let n = 0;
  await assert.rejects(RL.proxyIndexFetch('https://web.archive.org/cdx/search/cdx?url=www.womanaroundtown.com/x&output=json', new Error('rate_limited: q'), { dir, env, timeoutMs: 10000, fetchViaProxy: async () => { n++; return { content: '', status: 403, targetBody: '' }; } }),
    (e) => e.indexRefused === true && e.status === 403 && e.proxyCharged === true && e.noRetry === true && /^CDX HTTP 403\b/.test(e.message) && !e.authRequired);
  assert.equal(n, 1, 'one ask');
  await assert.rejects(RL.proxyIndexFetch('https://web.archive.org/cdx/search/cdx?url=y&output=json', new Error('rl'), { dir, env, timeoutMs: 10000, fetchViaProxy: async () => ({ content: '', status: 403, targetBody: 'Forbidden' }) }), (e) => e.kind === 'proxy_unavailable' && !e.indexRefused);
  // the snapshot lane never reads a 403 as a refused index
  await assert.rejects(RL.proxyIndexFetch('https://web.archive.org/web/20200101000000id_/https://x.com/a', new Error('rl'), { dir, env: { ...env, ARCHIVE_SNAPSHOT_PROXY_DAILY_CAP: '5' }, host: RL.WAYBACK_SNAPSHOT_LANE, timeoutMs: 10000, fetchViaProxy: async () => ({ content: '', status: 403, targetBody: '' }) }), (e) => !e.indexRefused);
});

// BRO-9244: a transparent ScrapingBee answer carrying spb-initial-status-code is the TARGET's status (an answer, no SB
// breaker trip); SB's own errors carry no such header and stay errors.
test('isTransparentTargetStatus: only a relayed target non-200 in transparent mode', () => {
  const { isTransparentTargetStatus: f } = require('./scraper.js');
  assert.equal(f({ transparentStatus: true }, 403, { 'spb-initial-status-code': '403' }), true);
  assert.equal(f({ transparentStatus: true }, 500, {}), false, "SB's own 500 (no header) stays an SB error");
  assert.equal(f({ transparentStatus: true }, 403, { 'spb-initial-status-code': '302' }), true, 'a redirect ending in a 403 is still a relay (header = INITIAL status)');
  assert.equal(f({ transparentStatus: true }, 500, { 'spb-initial-status-code': '' }), false);
  assert.equal(f({}, 403, { 'spb-initial-status-code': '403' }), false, 'opaque mode never resolves a non-200');
  assert.equal(f({ transparentStatus: true }, 200, { 'spb-initial-status-code': '200' }), false);
});

test('Wayback index proxy: IA 403 auth body is archive_auth_required (charged, no retry); CC and snapshot lanes unchanged', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'arl-'));
  try {
    const env = { ARCHIVE_RATE_DIR: dir, ARCHIVE_PROXY_DAILY_CAP: '5' };
    const body = '<title>403 Forbidden</title><p>This type of CDX query requires authorization.</p>';
    const asked = [];
    await assert.rejects(RL.proxyIndexFetch('https://web.archive.org/cdx/search/cdx?url=x&output=json', new Error('rate_limited: q'), { dir, env, timeoutMs: 10000, fetchViaProxy: async (u, o) => { asked.push(o); return { content: '', status: 403, targetBody: body }; } }),
      (e) => e.authRequired === true && e.proxyCharged === true && e.noRetry === true);
    assert.equal(asked.length, 1);
    assert.equal(asked[0].transparentStatus, true);
    // a non-auth 403 stays a plain proxy miss
    await assert.rejects(RL.proxyIndexFetch('https://web.archive.org/cdx/search/cdx?url=y&output=json', new Error('rl'), { dir, env, timeoutMs: 10000, fetchViaProxy: async () => ({ content: '', status: 403, targetBody: 'Forbidden' }) }), (e) => e.kind === 'proxy_unavailable' && !e.authRequired);
    // a relayed IA 5xx gets the one BRO-9196 retry (its own cap slot); a 200 on the retry is the answer
    let n = 0;
    const rows = await RL.proxyIndexFetch('https://web.archive.org/cdx/search/cdx?url=z&output=json', new Error('rl'), { dir, env, timeoutMs: 10000, fetchViaProxy: async () => (++n === 1 ? { content: '', status: 503, targetBody: 'Service Unavailable' } : { content: '[["timestamp"]]', status: 200 }) });
    assert.deepEqual([n, rows], [2, '[["timestamp"]]']);
    // the snapshot lane still asks opaquely
    const snapAsked = [];
    await RL.proxyIndexFetch('https://web.archive.org/web/20100101000000/https://x.test/a', new Error('rl'), { dir, env: { ...env, ARCHIVE_SNAPSHOT_PROXY_DAILY_CAP: '5' }, host: RL.WAYBACK_SNAPSHOT_LANE, timeoutMs: 10000, fetchViaProxy: async (u, o) => { snapAsked.push(o); return { content: 'x'.repeat(600), status: 200 }; } });
    assert.equal(snapAsked[0].transparentStatus, undefined);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// BRO-9244 class guard: the nightly URL_FIND pool kept the shared Wayback queue 180-290s deep, past ARCHIVE's 90s wait,
// so every ARCHIVE read was refused 'rate_limited: queue'. An 'urgent' read goes ahead of the queue; the pacing and the
// shared backoff still hold. Reverting the urgent path turns the first test red (the read is refused, 250s > 90s).
const W = 'web.archive.org';
function clockAt(t0) {
  const c = { t: t0, now: () => c.t, sleep: async (ms) => { c.t += ms; } };
  return c;
}
const seed = (dir, s) => { mkdirSync(dir, { recursive: true }); writeFileSync(path.join(dir, `${W}.json`), JSON.stringify(s)); };
const state = (dir) => JSON.parse(readFileSync(path.join(dir, `${W}.json`), 'utf8'));

test('BRO-9244: an urgent read is admitted within one gap of a 250s-deep queue and moves the queue back one gap', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'arl-'));
  try {
    const T = 1_000_000_000; const c = clockAt(T); const env = {};
    seed(dir, { nextSlotMs: T + 250000, backoffUntilMs: 0, backoffMs: 0, lastFireMs: T - 1000 });
    const got = await RL.acquire(W, { dir, env, now: c.now, sleep: c.sleep, maxWaitMs: 90000, priority: 'urgent' });
    assert.equal(got.slotMs, T + 5000, 'one gap (6s) after the last request sent');
    assert.ok(got.waitedMs <= 6000 && got.waitedMs < 90000);
    const s = state(dir);
    assert.equal(s.nextSlotMs, T + 256000, 'the queue tail moved back one gap (long-run rate unchanged)');
    assert.equal(s.shiftMs, 6000);
    // the same read at the default priority is still refused: the queue is too deep for its budget
    await assert.rejects(RL.acquire(W, { dir, env, now: c.now, sleep: c.sleep, maxWaitMs: 90000 }), (e) => e.waitTooLong && /queue/.test(e.message));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('BRO-9244: a reservation already waiting is pushed back one gap by an urgent read inserted ahead of it', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'arl-'));
  try {
    const T = 1_000_000_000; const env = {};
    seed(dir, { nextSlotMs: T + 12000, backoffUntilMs: 0, backoffMs: 0, lastFireMs: T - 1000 });
    let urgentSlot = null; let firstSleep = true;
    const c = { t: T };
    const now = () => c.t;
    const sleep = async (ms) => {
      if (firstSleep) { firstSleep = false; urgentSlot = (await RL.acquire(W, { dir, env, now, sleep: async () => {}, maxWaitMs: 90000, priority: 'urgent' })).slotMs; }
      c.t += ms;
    };
    const normal = await RL.acquire(W, { dir, env, now, sleep, maxWaitMs: 90000 });
    assert.equal(urgentSlot, T + 5000, 'urgent read one gap after the last request sent');
    assert.equal(normal.slotMs, T + 12000);
    assert.equal(c.t, T + 18000, 'the waiting reservation went one gap later');
    assert.equal(normal.waitedMs, 18000);
    assert.equal(state(dir).lastFireMs, T + 18000);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('BRO-9244: a shift that would take a waiting reservation past its budget is refused (typed rate_limited)', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'arl-'));
  try {
    const T = 1_000_000_000; const env = {};
    seed(dir, { nextSlotMs: T + 12000, backoffUntilMs: 0, backoffMs: 0, lastFireMs: T - 10000 });
    let first = true; const c = { t: T };
    const sleep = async (ms) => { if (first) { first = false; await RL.acquire(W, { dir, env, now: () => c.t, sleep: async () => {}, priority: 'urgent' }); } c.t += ms; };
    await assert.rejects(RL.acquire(W, { dir, env, now: () => c.t, sleep, maxWaitMs: 15000 }), (e) => e.rateLimited && e.waitTooLong);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('BRO-9244: an urgent read still honors the shared backoff and the learned gap; urgent reads stay two gaps apart', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'arl-'));
  try {
    const T = 1_000_000_000; const c = clockAt(T); const env = {};
    const b = await RL.reportFailure(W, { dir, env, now: c.now }); // 60s backoff, learned gap 12s
    await assert.rejects(RL.acquire(W, { dir, env, now: c.now, sleep: c.sleep, maxWaitMs: 30000, priority: 'urgent' }), (e) => e.waitTooLong && /shared backoff/.test(e.message));
    const a1 = await RL.acquire(W, { dir, env, now: c.now, sleep: c.sleep, maxWaitMs: 90000, priority: 'urgent' });
    assert.ok(a1.slotMs >= b.untilMs, 'never inside the backoff');
    const g = state(dir).gapMs; assert.equal(g, 12000);
    const a2 = await RL.acquire(W, { dir, env, now: c.now, sleep: c.sleep, maxWaitMs: 90000, priority: 'urgent' });
    assert.ok(a2.slotMs - a1.slotMs >= 2 * g, `urgent reads ${a2.slotMs - a1.slotMs}ms apart (need >= ${2 * g})`);
    const n = await RL.acquire(W, { dir, env, now: c.now, sleep: c.sleep, maxWaitMs: 90000 });
    assert.ok(n.slotMs - a2.slotMs >= g, 'a normal read after an urgent one keeps the gap');
    // a backoff started while an urgent read slept pauses it too
    const T2 = c.t; seed(dir, { ...state(dir), nextSlotMs: 0, lastFireMs: T2 - 1000, urgentNextMs: 0, backoffMs: 0, backoffUntilMs: 0, gapMs: 6000 });
    let hit = false;
    const sl = async (ms) => { if (!hit) { hit = true; await RL.reportFailure(W, { dir, env, now: c.now }); } c.t += ms; };
    const u = await RL.acquire(W, { dir, env, now: c.now, sleep: sl, maxWaitMs: 200000, priority: 'urgent' });
    assert.ok(u.slotMs >= T2 + 60000, 'urgent read re-queued behind the backoff that started while it waited');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('BRO-9244: only the ARCHIVE strategy deps read urgent (archiveFetch / gap-strategies wiring)', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'arl-'));
  const saved = { dir: process.env.ARCHIVE_RATE_DIR, fetch: globalThis.fetch };
  try {
    process.env.ARCHIVE_RATE_DIR = dir;
    const asked = [];
    globalThis.fetch = async (u) => { asked.push(u); return new Response('[["timestamp"],["20230325103818"]]', { status: 200 }); };
    const T = Date.now();
    seed(dir, { nextSlotMs: T + 250000, backoffUntilMs: 0, backoffMs: 0, lastFireMs: T - 60000 });
    const FAF = require('./fetch-archive-fallback.js');
    const GS = require('./gap-strategies.js');
    const snap = 'https://web.archive.org/web/20230325103818id_/https://example.com/review';
    await assert.rejects(GS.defaultDeps().fetchText(snap), (e) => e.rateLimited && e.waitTooLong, 'default deps (URL_FIND candidate reads) stay in the queue');
    assert.match(await GS.defaultDeps({ archivePriority: 'urgent' }).fetchText(snap), /20230325103818/);
    seed(dir, { ...state(dir), lastFireMs: 0, urgentNextMs: 0 });
    const errs = [];
    assert.deepEqual(await GS.defaultDeps({ archivePriority: 'urgent' }).listCaptureTimestamps('https://example.com/review', { limit: 5, onError: (e) => errs.push(e) }), ['20230325103818']);
    assert.equal(errs.length, 0);
    assert.equal(asked.length, 2);
  } finally {
    if (saved.dir === undefined) delete process.env.ARCHIVE_RATE_DIR; else process.env.ARCHIVE_RATE_DIR = saved.dir;
    globalThis.fetch = saved.fetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('BRO-9244: real clock, deep queue: urgent reads are all admitted in budget and no two requests go closer than the gap', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'arl-'));
  try {
    const G = 200; const lim = { dir, env: {}, gapMs: G };
    const sent = []; let stop = false;
    // 20 workers queueing without a wait bound (the URL_FIND pool): the queue is ~20 gaps deep, past the urgent budget.
    const pool = Array.from({ length: 20 }, async () => { while (!stop) { await RL.acquire(W, lim); sent.push(Date.now()); } });
    await new Promise((r) => setTimeout(r, 6 * G));
    let refused = 0;
    for (let i = 0; i < 6; i++) {
      try { await RL.acquire(W, { ...lim, maxWaitMs: 15 * G, priority: 'urgent' }); sent.push(Date.now()); } catch { refused++; }
      await new Promise((r) => setTimeout(r, G / 4));
    }
    stop = true; await Promise.all(pool);
    assert.equal(refused, 0, 'every urgent read admitted within its budget');
    const t = sent.sort((a, b) => a - b);
    let min = Infinity; for (let i = 1; i < t.length; i++) min = Math.min(min, t[i] - t[i - 1]);
    assert.ok(min >= 0.75 * G, `two requests only ${min}ms apart (gap ${G}ms)`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
