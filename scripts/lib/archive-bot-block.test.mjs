// BRO-9244 class guard: the Internet Archive's bot-block page is a block, not a speed limit. Read as load it doubled the
// shared Wayback gap to 60s and backed off every process, so the index lookups that still answered were starved too.
// Run: node --test scripts/lib/archive-bot-block.test.mjs
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { makeTmpDir } = require('./tmpdir-for-tests.js');
const RL = require('./archive-rate-limiter.js');
const AC = require('./archive-cdx.js');
const B = require('./gap-archive-run-breaker.js');
const N = require('./gap-recovery-nightly.js');
const S = require('./gap-strategies.js');
const RE = require('./gap-route-exhaustion.js');

const PAGE = '<html><body><p>Your request is being blocked because our system has flagged it as suspected abusive bot traffic.</p><p>info@archive.org N15</p></body></html>';
const SNAP = 'https://web.archive.org/web/20251029061942id_/https://www.example.com/review';
const INDEX = 'https://web.archive.org/cdx/search/cdx?url=example.com';
const tmp = () => makeTmpDir(after, 'archive-bot-block-');
const reply = (status, body) => async () => new Response(body, { status });
const state = (dir) => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'web.archive.org.json'), 'utf8')); } catch { return {}; } };
const events = (dir) => { try { return fs.readFileSync(path.join(dir, RL.EVENTS_FILE), 'utf8').trim().split('\n').map((l) => JSON.parse(l)); } catch { return []; } };
const opts = (dir, fetchImpl, extra = {}) => ({ fetchImpl, dir, sleep: async () => {}, ...extra });

test('a blocked snapshot read is archive_blocked: one event, no shared backoff, no slower gap', async () => {
  const dir = tmp();
  await assert.rejects(RL.rateLimitedFetch(SNAP, {}, opts(dir, reply(429, PAGE))), (e) => e.archiveBlocked === true && !e.rateLimited && /^archive_blocked: /.test(e.message));
  const s = state(dir);
  assert.ok(!s.backoffMs && !s.backoffUntilMs, JSON.stringify(s));
  assert.ok(!s.gapMs, `gap learned from a block: ${s.gapMs}`);
  assert.deepEqual(events(dir).map((e) => e.reason), ['archive_blocked']);
});

test('after a block, snapshot reads make no request; index lookups still do; the note expires', async () => {
  const dir = tmp(); let t = 1_000_000; let calls = 0;
  const now = () => t;
  const blocked = async () => { calls++; return new Response(PAGE, { status: 429 }); };
  await assert.rejects(RL.rateLimitedFetch(SNAP, {}, opts(dir, blocked, { now })), (e) => e.archiveBlocked);
  await assert.rejects(RL.rateLimitedFetch(SNAP, {}, opts(dir, blocked, { now })), (e) => e.archiveBlocked);
  assert.equal(calls, 1);
  assert.equal((await RL.rateLimitedFetch(INDEX, {}, opts(dir, reply(200, '[]'), { now }))).status, 200);
  t += RL.SNAPSHOT_BLOCK_TTL_MS + 1;
  assert.equal((await RL.rateLimitedFetch(SNAP, {}, opts(dir, reply(200, 'x'), { now }))).status, 200);
});

test('BRO-9198: the block stays noted for days, until a snapshot read succeeds', async () => {
  const dir = tmp(); let t = 1_000_000; const now = () => t;
  assert.equal(RL.snapshotBlockNotedAt({ dir }), null);
  await assert.rejects(RL.rateLimitedFetch(SNAP, {}, opts(dir, reply(429, PAGE), { now })), (e) => e.archiveBlocked);
  const at = t;
  t += 5 * 24 * 3600e3;
  assert.equal(RL.snapshotBlockError({ dir, now }), null, 'reads are tried again after the TTL');
  await RL.rateLimitedFetch(INDEX, {}, opts(dir, reply(200, '[]'), { now }));
  await RL.rateLimitedFetch(SNAP, {}, opts(dir, reply(404, 'x'), { now }));
  assert.equal(RL.snapshotBlockNotedAt({ dir }), at, 'an index answer or a 404 says nothing about the block');
  await RL.rateLimitedFetch(SNAP, {}, opts(dir, reply(200, 'x'), { now }));
  assert.equal(RL.snapshotBlockNotedAt({ dir }), null);
});

test('BRO-9198: a snapshot read admitted before the block cannot cancel it when it succeeds later', async () => {
  const dir = tmp(); let t = 1_000_000; const now = () => t; let calls = 0;
  const slow = async () => {
    calls++; t += 5000; // while this read is in flight another one is blocked
    await assert.rejects(RL.rateLimitedFetch(SNAP, {}, opts(dir, reply(429, PAGE), { now })), (e) => e.archiveBlocked);
    t += 5000;
    return new Response('x');
  };
  assert.equal((await RL.rateLimitedFetch(SNAP, {}, opts(dir, slow, { now }))).status, 200);
  assert.ok(RL.snapshotBlockNotedAt({ dir }) !== null);
  await assert.rejects(RL.rateLimitedFetch(SNAP, {}, opts(dir, slow, { now })), (e) => e.archiveBlocked);
  assert.equal(calls, 1, 'other reads still make no request');
});

test('reads already queued when the block is learned send nothing', async () => {
  const dir = tmp(); let calls = 0;
  const blocked = async () => { calls++; return new Response(PAGE, { status: 403 }); };
  const lim = { fetchImpl: blocked, dir, gapMs: 150 };
  const got = await Promise.allSettled([1, 2, 3].map(() => RL.rateLimitedFetch(SNAP, {}, lim)));
  assert.ok(got.every((g) => g.status === 'rejected' && g.reason.archiveBlocked));
  assert.equal(calls, 1);
});

test('another process sees the block: no request, and never a rate_limited error the proxy lane would pick up', async () => {
  const dir = tmp();
  await assert.rejects(RL.rateLimitedFetch(SNAP, {}, opts(dir, reply(429, PAGE))), (e) => e.archiveBlocked);
  const code = `const RL=require(${JSON.stringify(require.resolve('./archive-rate-limiter.js'))});let n=0;RL.rateLimitedFetch(${JSON.stringify(SNAP)},{},{dir:${JSON.stringify(dir)},fetchImpl:async()=>{n++;return new Response('x')}}).catch((e)=>console.log(n,!!e.archiveBlocked,!!e.rateLimited))`;
  assert.equal(execFileSync(process.execPath, ['-e', code], { encoding: 'utf8' }).trim(), '0 true false');
  // learned while this read waits for admission, and admission is then refused
  const dir2 = tmp(); const t0 = Date.now();
  fs.writeFileSync(path.join(dir2, 'web.archive.org.json'), JSON.stringify({ nextSlotMs: t0 + 3600e3, backoffUntilMs: t0 + 3600e3, backoffMs: 900000 }));
  let reads = 0; const orig = fs.readFileSync;
  fs.readFileSync = (f, ...a) => { if (String(f).endsWith(RL.SNAPSHOT_BLOCK_FILE) && reads++ === 0) throw new Error('not noted yet'); return orig(f, ...a); };
  fs.copyFileSync(path.join(dir, RL.SNAPSHOT_BLOCK_FILE), path.join(dir2, RL.SNAPSHOT_BLOCK_FILE));
  try { await assert.rejects(RL.rateLimitedFetch(SNAP, {}, opts(dir2, reply(200, 'x'), { maxWaitMs: 10 })), (e) => e.archiveBlocked === true && !e.rateLimited); } finally { fs.readFileSync = orig; }
});

test('a block page cut off mid-body is still a block', async () => {
  const dir = tmp();
  const cut = async () => { let n = 0; return new Response(new ReadableStream({ pull(c) { if (n++ === 0) c.enqueue(new TextEncoder().encode(PAGE)); else return new Promise((ok) => setTimeout(() => { c.error(new Error('ECONNRESET')); ok(); }, 30)); } }), { status: 429 }); };
  await assert.rejects(RL.rateLimitedFetch(SNAP, {}, opts(dir, cut)), (e) => e.archiveBlocked === true);
  assert.ok(!state(dir).backoffMs);
});

test('a plain 429, and the block text on an index lookup, keep the shared backoff', async () => {
  for (const [url, body] of [[SNAP, 'Too Many Requests'], [INDEX, PAGE]]) {
    const dir = tmp();
    await assert.rejects(RL.rateLimitedFetch(url, {}, opts(dir, reply(429, body))), (e) => e.rateLimited === true && !e.archiveBlocked);
    assert.ok(state(dir).backoffMs > 0);
  }
});

test('an archived 403 page without the block text is returned with its body readable', async () => {
  const r = await RL.rateLimitedFetch(SNAP, {}, opts(tmp(), reply(403, 'Forbidden by origin')));
  assert.equal(r.status, 403);
  assert.equal(await r.text(), 'Forbidden by origin');
  assert.equal(AC.isArchiveBotBlock(200, PAGE), false, 'an article quoting the phrase is not a block');
});

test('archive() stops at the first blocked capture, is non-evidence, then skips the listing too', async () => {
  const prev = { dir: process.env.ARCHIVE_RATE_DIR, fetch: globalThis.fetch };
  process.env.ARCHIVE_RATE_DIR = tmp();
  let reads = 0; let listings = 0;
  globalThis.fetch = async () => { reads++; return new Response(PAGE, { status: 429 }); };
  const deps = { listCaptureTimestamps: async () => { listings++; return ['20200101000000', '20210101000000']; },
    archiveSnapshotFetchUrl: (u, ts) => `https://web.archive.org/web/${ts}id_/${u}`,
    fetchText: async (u) => (await require('./fetch-archive-fallback.js').archiveFetch(u)).text() };
  try {
    for (let i = 0; i < 2; i++) {
      const got = await S.archive({ url: 'https://www.example.com/review' }, deps);
      assert.equal(got.outcome, 'non_evidence');
      assert.equal(N.archiveUnavailableSubtype(got.reason), 'archive_blocked');
      assert.doesNotMatch(got.reason, RE.ARCHIVE_REFUSED_RE, 'a block never counts toward giving a review up');
    }
    assert.deepEqual([reads, listings], [1, 1]);
  } finally {
    globalThis.fetch = prev.fetch;
    if (prev.dir === undefined) delete process.env.ARCHIVE_RATE_DIR; else process.env.ARCHIVE_RATE_DIR = prev.dir;
  }
});

test('the run breaker opens on the first archive_blocked', () => {
  const b = B.createArchiveRunBreaker();
  b.record({ ok: false, outcome: 'non_evidence', reason: 'archive_unavailable: archive_blocked: x' });
  assert.equal(b.isOpen(), true);
  assert.equal(b.stats().blocked, true);
});

test('the nightly counts a block as busy and says so; a normal night has no such alert', () => {
  const row = (reason) => {
    const bs = {};
    N.bumpStrategyOutcome(bs, 'ARCHIVE', { outcome: 'non_evidence', reason });
    return N.buildNightlyRow({ runId: 'nightly-2026-12-19T0630-1', status: 'ran', summary: { attempted: 1, accepted: 0, landed: 0, byStrategy: bs }, counts: {}, nowMs: Date.parse('2026-12-19T09:00:00Z') });
  };
  const hit = row('archive_unavailable: archive_blocked: x');
  assert.equal(N.archiveBusyShare(hit).share, 1);
  assert.ok(hit.alerts.some((a) => a.key === 'archive_blocked' && /Internet Archive is blocking/.test(a.text)));
  assert.ok(!row('archive_unavailable: rate_limited: x').alerts.some((a) => a.key === 'archive_blocked'));
});
