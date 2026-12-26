// BRO-9244: a depth cap for the nightly URL_FIND pool's Wayback reads, so ARCHIVE snapshot reads (90s queue limit) are
// admitted. Red with the maxQueueMs change reverted (the capped caller reserves into a deep queue), green after.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const RL = require('./archive-rate-limiter.js');
const LIB = path.resolve(path.dirname(new URL(import.meta.url).pathname), 'archive-rate-limiter.js');
const W = RL.WAYBACK;
const stateOf = (dir) => JSON.parse(readFileSync(path.join(dir, `${W}.json`), 'utf8'));

function fakeClock(start = 1_700_000_000_000) {
  const c = { t: start, onSleep: null };
  c.now = () => c.t;
  c.sleep = async (ms) => { if (c.onSleep) c.onSleep(ms); c.t += ms; };
  return c;
}

test('250s-deep queue: a depth-capped caller reserves nothing while over the cap, then joins FIFO behind it', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'arq-'));
  try {
    const c = fakeClock();
    const deep = c.t + 250000;
    writeFileSync(path.join(dir, `${W}.json`), JSON.stringify({ nextSlotMs: deep, backoffUntilMs: 0, backoffMs: 0 }));
    const seen = [];
    c.onSleep = () => seen.push(stateOf(dir).nextSlotMs);
    const got = await RL.acquire(W, { gapMs: 6000, maxWaitMs: Infinity, maxQueueMs: 60000, now: c.now, sleep: c.sleep, dir, env: {} });
    // every hold-back nap happened with the shared next slot untouched (old code reserved at once: seen[0] = deep + gap)
    const holdNaps = seen.slice(0, -1);
    assert.ok(holdNaps.length >= 1, 'held back at least once');
    for (const n of holdNaps) assert.equal(n, deep, 'nextSlotMs moved while the capped caller was holding back');
    assert.equal(got.slotMs, deep, 'took the normal FIFO slot behind the existing queue');
    assert.ok(got.queuedMs + 6000 <= 60000, `left a ${got.queuedMs + 6000}ms-deep queue, over the 60s cap`);
    assert.equal(stateOf(dir).nextSlotMs, deep + 6000);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a queue that stays over the cap ends in a typed refusal (waitTooLong) without the caller ever reserving', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'arq-'));
  try {
    const c = fakeClock();
    writeFileSync(path.join(dir, `${W}.json`), JSON.stringify({ nextSlotMs: c.t + 250000, backoffUntilMs: 0, backoffMs: 0 }));
    // Other (uncapped, old-code) processes keep arriving: each nap, the queue tail moves on by the time that passed.
    let expectNext = c.t + 250000;
    c.onSleep = (ms) => { expectNext += ms; writeFileSync(path.join(dir, `${W}.json`), JSON.stringify({ ...stateOf(dir), nextSlotMs: expectNext })); };
    await assert.rejects(
      RL.acquire(W, { gapMs: 6000, maxWaitMs: 300000, maxQueueMs: 60000, now: c.now, sleep: c.sleep, dir, env: {} }),
      (e) => e.rateLimited && e.kind === 'rate_limited' && e.waitTooLong === true,
    );
    assert.equal(stateOf(dir).nextSlotMs, expectNext, 'the refused caller reserved a slot');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('uncapped / ARCHIVE callers keep the old FIFO path; maxQueueMs 0/null is off', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'arq-'));
  try {
    const c = fakeClock();
    writeFileSync(path.join(dir, `${W}.json`), JSON.stringify({ nextSlotMs: c.t + 80000, backoffUntilMs: 0, backoffMs: 0 }));
    const a = await RL.acquire(W, { gapMs: 6000, maxWaitMs: 90000, now: c.now, sleep: c.sleep, dir, env: {} });
    assert.equal(a.queuedMs, 80000);
    const c2 = fakeClock(c.t);
    const before = stateOf(dir).nextSlotMs;
    const b = await RL.acquire(W, { gapMs: 6000, maxWaitMs: Infinity, maxQueueMs: 0, now: c2.now, sleep: c2.sleep, dir, env: {} });
    assert.equal(b.slotMs, before);
    assert.equal(RL.urlFindQueueCapMs({}), null);
    assert.equal(RL.urlFindQueueCapMs({ ARCHIVE_URL_FIND_QUEUE_CAP_MS: '0' }), null);
    assert.equal(RL.urlFindQueueCapMs({ ARCHIVE_URL_FIND_QUEUE_CAP_MS: '' }), null);
    assert.equal(RL.urlFindQueueCapMs({ ARCHIVE_URL_FIND_QUEUE_CAP_MS: '60000' }), 60000);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('nightly shape (scaled): a capped URL_FIND pool flooding the queue still lets a short-budget ARCHIVE read in', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'arq-'));
  try {
    const gapMs = 50; const cap = 300; const archiveMax = 450; // 6s gap / 60s cap / 90s ARCHIVE limit, scaled down
    const env = {};
    const pool = Array.from({ length: 20 }, () => RL.acquire(W, { gapMs, maxWaitMs: Infinity, maxQueueMs: cap, dir, env }));
    await new Promise((r) => setTimeout(r, 30));
    // without the cap the pool's 20 reservations make the queue ~1000ms deep and this read is refused
    const archive = await RL.acquire(W, { gapMs, maxWaitMs: archiveMax, dir, env });
    assert.ok(archive.queuedMs <= cap, `ARCHIVE joined a ${archive.queuedMs}ms queue`);
    const all = [archive, ...(await Promise.all(pool))];
    const slots = all.map((g) => g.slotMs).sort((x, y) => x - y);
    for (let i = 1; i < slots.length; i++) assert.ok(slots[i] - slots[i - 1] >= gapMs, `slots ${slots[i] - slots[i - 1]}ms apart`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

function child(code, env) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ['-e', code], { env: { ...process.env, ...env, LIB } });
    let out = ''; let err = '';
    p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err += d; });
    p.on('close', (x) => (x === 0 ? resolve(out.trim()) : reject(new Error(`child exit ${x}: ${err}`))));
  });
}

test('two processes (one uncapped flooding, one capped) never take slots closer than the full gap; the capped one never joins past its cap', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'arq-'));
  try {
    const env = { ARCHIVE_RATE_DIR: dir, ARCHIVE_RATE_WAYBACK_GAP_MS: '150' };
    const flood = `const RL=require(process.env.LIB);(async()=>{const g=await Promise.all(Array.from({length:10},()=>RL.acquire('web.archive.org').then((x)=>({...x,at:Date.now()}))));console.log(JSON.stringify(g));})()`;
    const capped = `const RL=require(process.env.LIB);(async()=>{await new Promise(r=>setTimeout(r,80));const o=[];for(let i=0;i<4;i++){const g=await RL.acquire('web.archive.org',{maxQueueMs:300,maxWaitMs:20000});o.push({...g,at:Date.now()});}console.log(JSON.stringify(o));})()`;
    const [a, b] = (await Promise.all([child(flood, env), child(capped, env)])).map((x) => JSON.parse(x));
    const all = [...a, ...b];
    assert.equal(all.length, 14);
    const slots = all.map((x) => x.slotMs).sort((x, y) => x - y);
    for (let i = 1; i < slots.length; i++) assert.ok(slots[i] - slots[i - 1] >= 150, `slots ${i - 1},${i} only ${slots[i] - slots[i - 1]}ms apart`);
    for (const g of all) assert.ok(g.at >= g.slotMs - 2, 'request issued before its slot');
    for (const g of b) assert.ok(typeof g.queuedMs === 'number' && g.queuedMs + 150 <= 300, `capped process joined a ${g.queuedMs}ms queue`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('gap-url-find fetchText wires ARCHIVE_URL_FIND_QUEUE_CAP_MS onto Wayback reads (and only when it is set)', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'arq-'));
  const keys = ['ARCHIVE_RATE_DIR', 'ARCHIVE_URL_FIND_QUEUE_CAP_MS', 'ARCHIVE_PROXY_DAILY_CAP'];
  const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  const realFetch = globalThis.fetch;
  const url = 'https://web.archive.org/cdx/search/cdx?url=nytimes.com/x&output=json';
  try {
    Object.assign(process.env, { ARCHIVE_RATE_DIR: dir, ARCHIVE_PROXY_DAILY_CAP: '0' });
    globalThis.fetch = async () => new Response('[]', { status: 200 });
    const { fetchText } = require('./gap-url-find.js').defaultDeps();
    const deepen = () => { const tail = Date.now() + 1500; writeFileSync(path.join(dir, `${W}.json`), JSON.stringify({ nextSlotMs: tail, backoffUntilMs: 0, backoffMs: 0 })); return tail; };
    // cap on: the read holds back without reserving while the queue is 1.5s deep (cap 0.4s)
    process.env.ARCHIVE_URL_FIND_QUEUE_CAP_MS = '400';
    let tail = deepen();
    const p = fetchText(url, { maxWaitMs: 30000, timeoutMs: 5000 });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(stateOf(dir).nextSlotMs, tail, 'a capped read reserved into a queue deeper than its cap');
    assert.equal(await p, '[]');
    // cap off (0): the old path reserves at once
    process.env.ARCHIVE_URL_FIND_QUEUE_CAP_MS = '0';
    tail = deepen();
    const q = fetchText(url, { maxWaitMs: 30000, timeoutMs: 5000 });
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(stateOf(dir).nextSlotMs > tail, 'with the cap off the read queues as before');
    assert.equal(await q, '[]');
  } finally {
    globalThis.fetch = realFetch;
    for (const k of keys) { if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k]; }
    rmSync(dir, { recursive: true, force: true });
  }
});

const EXACT = 'https://web.archive.org/cdx/search/cdx?url=nytimes.com%2F2014%2F04%2F04%2Ftheater%2Fx.html&fl=original,timestamp,statuscode&limit=5';
async function withEnv(vals, fn) {
  const prev = Object.fromEntries(Object.keys(vals).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vals);
  try { return await fn(); } finally { for (const k of Object.keys(vals)) { if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k]; } }
}

test('a capped read refused for queue depth never takes the paid proxy lane, and its held time extends the caller clock; an upstream backoff still does', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'arq-'));
  const scraper = require('./scraper.js');
  const realSb = scraper.fetchWithScrapingBee;
  const realFetch = globalThis.fetch;
  const proxied = [];
  let keep = null;
  try {
    scraper.fetchWithScrapingBee = async (u) => { proxied.push(u); return { content: 'com,nytimes)/x 20140404120000 http://x 200\n', status: 200 }; };
    globalThis.fetch = async () => { throw new Error('no direct request expected'); };
    await withEnv({ ARCHIVE_RATE_DIR: dir, ARCHIVE_PROXY_DAILY_CAP: '10', ARCHIVE_URL_FIND_QUEUE_CAP_MS: '400' }, async () => {
      const { fetchText } = require('./gap-url-find.js').defaultDeps();
      // other processes keep the queue ~1s deep, so the capped read holds back until its 1.5s budget runs out
      const deepen = () => writeFileSync(path.join(dir, `${W}.json`), JSON.stringify({ nextSlotMs: Date.now() + 1000, backoffUntilMs: 0, backoffMs: 0 }));
      deepen(); keep = setInterval(deepen, 20);
      const waits = [];
      await assert.rejects(fetchText(EXACT, { maxWaitMs: 1500, timeoutMs: 20000, onWait: (w) => waits.push(w) }), (e) => e.rateLimited && e.waitTooLong && e.queueCapped);
      clearInterval(keep); keep = null;
      assert.deepEqual(proxied, [], 'a local depth refusal spent a proxy credit');
      assert.ok(waits.length === 1 && waits[0] >= 300, `held time not reported to onWait: ${JSON.stringify(waits)}`);
      // the host refusing us (shared backoff) keeps the proxy rescue, cap or not
      writeFileSync(path.join(dir, `${W}.json`), JSON.stringify({ nextSlotMs: Date.now() + 600000, backoffUntilMs: Date.now() + 600000, backoffMs: 600000 }));
      assert.match(await fetchText(EXACT, { maxWaitMs: 1000, timeoutMs: 20000 }), / 200\n$/);
      assert.deepEqual(proxied, [EXACT]);
    });
  } finally {
    if (keep) clearInterval(keep);
    scraper.fetchWithScrapingBee = realSb; globalThis.fetch = realFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a backoff started while a caller slept is honored: a re-acquire that cannot fit the budget refuses (never fires in the backoff)', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'arq-'));
  try {
    const c = fakeClock();
    writeFileSync(path.join(dir, `${W}.json`), JSON.stringify({ nextSlotMs: c.t + 3000, backoffUntilMs: 0, backoffMs: 0 }));
    let once = false;
    c.onSleep = () => { if (once) return; once = true; writeFileSync(path.join(dir, `${W}.json`), JSON.stringify({ ...stateOf(dir), backoffUntilMs: c.t + 120000, backoffMs: 60000 })); };
    await assert.rejects(RL.acquire(W, { gapMs: 6000, maxWaitMs: 30000, now: c.now, sleep: c.sleep, dir, env: {} }),
      (e) => e.rateLimited && e.waitTooLong && e.waitedMs >= 3000);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the cap counts the learned gap: a capped caller is admitted only if slot + effective gap stays within the cap', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'arq-'));
  try {
    const c = fakeClock();
    const tail = c.t + 50000;
    writeFileSync(path.join(dir, `${W}.json`), JSON.stringify({ nextSlotMs: tail, backoffUntilMs: 0, backoffMs: 0, gapMs: 60000 }));
    const seen = [];
    c.onSleep = () => seen.push(stateOf(dir).nextSlotMs);
    const got = await RL.acquire(W, { gapMs: 6000, maxWaitMs: Infinity, maxQueueMs: 60000, now: c.now, sleep: c.sleep, dir, env: {} });
    assert.equal(seen[0], tail, 'admitted at 50s with a 60s learned gap (the next ARCHIVE read would see ~110s)');
    assert.equal(got.queuedMs, 0, 'an idle queue admits even when the learned gap equals the cap');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('capped callers with a finite budget all get in while slots exist (no starvation to refusal)', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'arq-'));
  try {
    const all = await Promise.all(Array.from({ length: 8 }, () => RL.acquire(W, { gapMs: 40, maxWaitMs: 6000, maxQueueMs: 120, dir, env: {} })));
    assert.equal(all.length, 8);
    const slots = all.map((g) => g.slotMs).sort((x, y) => x - y);
    for (let i = 1; i < slots.length; i++) assert.ok(slots[i] - slots[i - 1] >= 40);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the prefix lane never takes the cap: priority low/normal reads ignore the env, the nightly strips it from the lane spawn', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'arq-'));
  const realFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response('[]', { status: 200 });
    await withEnv({ ARCHIVE_RATE_DIR: dir, ARCHIVE_PROXY_DAILY_CAP: '0', ARCHIVE_URL_FIND_QUEUE_CAP_MS: '400' }, async () => {
      const { fetchText } = require('./gap-url-find.js').defaultDeps();
      const tail = Date.now() + 1500;
      writeFileSync(path.join(dir, `${W}.json`), JSON.stringify({ nextSlotMs: tail, backoffUntilMs: 0, backoffMs: 0 }));
      const p = fetchText(EXACT, { maxWaitMs: 30000, timeoutMs: 5000, priority: 'normal' });
      await new Promise((r) => setTimeout(r, 300));
      assert.ok(stateOf(dir).nextSlotMs > tail, 'a prefix-lane read held back under the URL_FIND cap');
      assert.equal(await p, '[]');
    });
    assert.deepEqual(RL.withoutUrlFindQueueCap({ A: '1', ARCHIVE_URL_FIND_QUEUE_CAP_MS: '60000' }), { A: '1' });
    const src = readFileSync(path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', 'gap-recovery-nightly.js'), 'utf8');
    const envBlock = src.slice(src.indexOf('const env = {'), src.indexOf('};', src.indexOf('const env = {')));
    assert.match(envBlock, /ARCHIVE_URL_FIND_QUEUE_CAP_MS:/, 'the nightly env block (driver / URL_FIND pool) sets the cap');
    const lane = src.slice(src.indexOf("'wayback-prefix-lane.js'"), src.indexOf("'wayback-prefix-lane.js'") + 400);
    assert.match(lane, /withoutUrlFindQueueCap\(/, 'the prefix lane spawn strips the cap');
  } finally {
    globalThis.fetch = realFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});
