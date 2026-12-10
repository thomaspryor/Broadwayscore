// BRO-8949 class guard: the Wayback backlog forecast must count the CDX calls the lane still has to make (the unit of
// its measured "cached N" rate), not queue files. Live 2026-12-08: 6449 files were 5554 calls, so counting files
// put the forecast at 13.5d when the real figure was 11.6d, and it would have FAILed on a phantom backlog.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const W = require('./wayback-query-plan.js');

const Q = (prefix, { from = '20160101', to = '20161231', tok = 'hamilton' } = {}) =>
  `https://web.archive.org/cdx/search/cdx?url=${encodeURIComponent(prefix)}&matchType=prefix&from=${from}&to=${to}&filter=original:.*${tok}.*&collapse=urlkey&fl=original%2Ctimestamp%2Cstatuscode&limit=200`;
const legacy = (q, showId, outletId = 'variety') => ({ q, showId, outletId, waiting: [{ showId, outletId }], attempts: 0 });

test('legacy files on one prefix with the same window fold into ONE call (title filters merge)', () => {
  const items = [legacy(Q('variety.com/2016/legit/', { tok: 'hamilton' }), 'a'), legacy(Q('variety.com/2016/legit/', { tok: 'waitress' }), 'b'), legacy(Q('variety.com/2016/legit/', { tok: 'shuffle' }), 'c')];
  assert.equal(W.pendingCalls(items), 1);
});

test('different windows on one prefix are asked separately; a split group asks each query alone', () => {
  const a = Q('variety.com/2016/legit/', { tok: 'hamilton' });
  const b = Q('variety.com/2016/legit/', { tok: 'waitress', from: '20160301' });
  const c = Q('variety.com/2016/legit/', { tok: 'shuffle' });
  assert.equal(W.pendingCalls([legacy(a, 'a'), legacy(b, 'b'), legacy(c, 'c')]), 2);
  assert.equal(W.pendingCalls([{ q: a, split: true, group: W.groupKeyOf(a), members: [{ q: a, showId: 'a' }, { q: c, showId: 'c' }] }]), 2);
});

test('over-broad and already-answered member queries are never asked; the same query for two reviews is one call', () => {
  const broad = Q('theguardian.com/stage/');
  const answered = Q('nytimes.com/2016/theater/');
  const live = Q('vulture.com/2016/');
  const cache = new Map([[answered, { status: 'ok', body: '' }]]);
  const items = [legacy(broad, 'a'), legacy(answered, 'b'), legacy(live, 'c'), legacy(live, 'd')];
  assert.equal(W.pendingCalls(items, { cacheRead: (q) => cache.get(q) || null }), 1);
});

test('parked (failed) and refused cache entries and refused hosts are never asked, as in the drain', () => {
  const parked = Q('variety.com/2015/');
  const refusedQ = Q('observer.com/2016/');
  const onRefusedHost = Q('nytimes.com/2016/theater/');
  const live = Q('vulture.com/2016/');
  const cache = new Map([[parked, { status: 'failed' }], [refusedQ, { status: 'refused' }]]);
  const items = [legacy(parked, 'a'), legacy(refusedQ, 'b'), legacy(onRefusedHost, 'c'), legacy(live, 'd')];
  assert.equal(W.pendingCalls(items, { cacheRead: (q) => cache.get(q) || null, refused: new Set(['nytimes.com']) }), 1);
});

test('backlog-forecast build() reports calls, not files, from a real queue directory', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-calls-'));
  const qd = path.join(home, '.broadwayscore-state', 'wayback-prefix', 'queue');
  fs.mkdirSync(qd, { recursive: true });
  ['hamilton', 'waitress', 'shuffle', 'bright'].forEach((tok, i) => fs.writeFileSync(path.join(qd, `f${i}.json`), JSON.stringify(legacy(Q('variety.com/2016/legit/', { tok }), `s${i}`))));
  const { build } = require('../backlog-forecast.js');
  const out = build({ home, now: Date.now(), drainH: 0, sweepCode: '' });
  const r = out.results.find((x) => x.name === 'wayback-prefix-queue');
  assert.ok(r, JSON.stringify(out).slice(0, 400));
  assert.match(r.line, /\b1 CDX calls?\b/, r.line);
  fs.rmSync(home, { recursive: true, force: true });
});

test('parity: pendingCalls before a drain equals the CDX calls the real drainPrefixQueue makes (reviewer class guard)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wq-parity-'));
  const qd = path.join(dir, 'queue'); fs.mkdirSync(qd, { recursive: true });
  const qs = [
    Q('variety.com/2016/legit/', { tok: 'hamilton' }), Q('variety.com/2016/legit/', { tok: 'waitress' }), // one merged call
    Q('variety.com/2016/legit/', { tok: 'shuffle', from: '20160301' }), // same prefix, other window: own call
    Q('vulture.com/2016/', { tok: 'a' }), Q('vulture.com/2016/', { tok: 'a' }), // same query twice: one call
    Q('theguardian.com/stage/'), // over-broad: never asked
    Q('observer.com/2016/'), // answered already: never asked
  ];
  qs.forEach((q, i) => fs.writeFileSync(path.join(qd, `f${i}.json`), JSON.stringify(legacy(q, `s${i}`))));
  W.writePrefixCache(Q('observer.com/2016/'), { status: 'ok', body: '' }, { dir });
  const expected = W.pendingCalls(W.listQueue({ dir }), { cacheRead: (q) => W.readPrefixCache(q, { dir }), refused: W.refusedHosts({ dir }) });
  let calls = 0;
  const stats = await W.drainPrefixQueue({ dir, budgetMs: 60000, fetchText: async () => { calls++; return ''; } });
  assert.equal(expected, 3);
  assert.equal(calls, expected, JSON.stringify(stats));
  assert.equal(stats.ok, expected);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a running final drain is seen even after its own "final drain start: forecast" lines (live 2026-12-08 11:07Z)', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-drain-'));
  const qd = path.join(home, '.broadwayscore-state', 'wayback-prefix', 'queue');
  const logDir = path.join(home, 'Library', 'Logs', 'broadwayscore');
  fs.mkdirSync(qd, { recursive: true }); fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(path.join(qd, 'f0.json'), JSON.stringify(legacy(Q('variety.com/2016/legit/'), 's0')));
  const t = (ms) => new Date(Date.now() - ms).toISOString();
  const lines = (endLine) => [
    `[url-find-sweep ${t(3 * 3600e3)}] final drain: 6814 prefix queries queued; up to 336h`,
    `[url-find-sweep ${t(3 * 3600e3)}] final drain start: forecast OK   wayback-prefix-queue: 5355 CDX calls`,
    `[url-find-sweep ${t(3 * 3600e3)}] final drain start: forecast note: final drain in progress (336h left)`,
    `[url-find-sweep ${t(3 * 3600e3)}] wayback prefix lane (final drain): 30 min`,
    ...(endLine ? [`[url-find-sweep ${t(3600e3)}] ${endLine}`] : []),
  ].join('\n') + '\n';
  const { build } = require('../backlog-forecast.js');
  const run = () => build({ home, now: Date.now(), sweepCode: '' });
  fs.writeFileSync(path.join(logDir, 'gap-url-find-sweep.log'), lines(null));
  let out = run();
  assert.ok(out.notes.some((n) => /final drain in progress \(33[0-9]h left\)/.test(n)), JSON.stringify(out.notes));
  for (const end of ['final drain stop:empty: 0 left', 'final drain stopped: 12 left']) {
    fs.writeFileSync(path.join(logDir, 'gap-url-find-sweep.log'), lines(end));
    out = run();
    assert.ok(!out.notes.some((n) => /final drain in progress/.test(n)), `${end}: ${JSON.stringify(out.notes)}`);
  }
  fs.rmSync(home, { recursive: true, force: true });
});

test('laneRate: once final-drain chunks exist, sparse pass-gap chunks no longer dilute the drain duty', () => {
  const F = require('./backlog-forecast.js');
  const now = Date.parse('2026-12-08T13:00:00Z');
  const ev = (why, s, e) => ({ why, startMs: Date.parse(`2026-12-08T${s}:00Z`), endMs: Date.parse(`2026-12-08T${e}:00Z`), hours: (Date.parse(`2026-12-08T${e}:00Z`) - Date.parse(`2026-12-08T${s}:00Z`)) / 3600e3, cached: 10 });
  const passGaps = [ev('pass gap', '01:00', '01:20'), ev('pass gap', '05:00', '05:20'), ev('pass gap', '09:00', '09:20')];
  const finals = [ev('final drain', '11:00', '11:30'), ev('final drain', '11:45', '12:15'), ev('final drain', '12:30', '13:00')];
  assert.ok(F.laneRate(passGaps, { nowMs: now }).duty < 0.15); // sweep era: sparse
  const d = F.laneRate([...passGaps, ...finals], { nowMs: now }).duty;
  assert.ok(Math.abs(d - 0.75) < 0.01, String(d)); // 90 lane-min over 120 wall-min
  assert.equal(F.laneRate([...passGaps, finals[0]], { nowMs: now }).duty, null); // one drain chunk: the default applies
});

test('a running final drain is still seen when batch chatter buries its start line past 8MB (live 2026-12-09 23:58Z: 498d FAIL)', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-bury-'));
  const qd = path.join(home, '.broadwayscore-state', 'wayback-prefix', 'queue');
  const logDir = path.join(home, 'Library', 'Logs', 'broadwayscore');
  fs.mkdirSync(qd, { recursive: true }); fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(path.join(qd, 'f0.json'), JSON.stringify(legacy(Q('variety.com/2016/legit/'), 's0')));
  const t = (ms) => new Date(Date.now() - ms).toISOString();
  const chatter = '  [s1]   → Trying Playwright (last resort)... padding padding padding padding padding padding\n'.repeat(120000); // ~11MB
  const log = `[url-find-sweep ${t(20 * 3600e3)}] final drain: 6814 prefix queries queued; up to 336h\n`
    + `[url-find-sweep ${t(19 * 3600e3)}] wayback prefix lane: exit 0; wayback-prefix-lane: ran 80, cached 40 (answering 40 review queries), host-refused 0, failed 0 (dropped 0), unblocked 40 review(s), 6000 left; stopped: budget\n`
    + chatter
    + `[url-find-sweep ${t(600e3)}] pass 1: 404 link searches (403 reviews) → Théâtre «✓», 28 clean; est. spend serp>=4332 (before)\n`;
  const file = path.join(logDir, 'gap-url-find-sweep.log');
  fs.writeFileSync(file, log);
  assert.ok(Buffer.byteLength(log) > 9 * 1024 * 1024, 'fixture must exceed the 8MB tail');
  const { build, ownLogLines } = require('../backlog-forecast.js');
  const lines = ownLogLines(file);
  assert.equal(lines.length, 3, JSON.stringify(lines.map((l) => l.slice(0, 60))));
  assert.match(lines[0], /final drain: 6814/);
  const out = build({ home, now: Date.now(), sweepCode: '' });
  assert.ok(out.notes.some((n) => /final drain in progress \(31[0-9]h left\)/.test(n)), JSON.stringify(out.notes));
  // chunk boundaries: a tiny chunk size keeps exactly the same lines (none split or dropped)
  assert.deepEqual(ownLogLines(file, { chunkBytes: 4093 }), lines);
  // every chunk edge across the multibyte characters of the newest line: never garbled (bytes are carried, not text)
  const tailFile = path.join(logDir, 'tail.log'); const last = lines[2];
  fs.writeFileSync(tailFile, `  [s0] chatter\n${last}\n`);
  for (let c = 1; c <= Buffer.byteLength(last) + 16; c++) assert.deepEqual(ownLogLines(tailFile, { chunkBytes: c }), [last], `chunkBytes ${c}`);
  assert.match(last, /→ Théâtre «✓»/);
  // the nightly log keeps its own [gap-nightly ...] lines and drops everything else
  const { NIGHTLY_LINE } = require('../backlog-forecast.js');
  const nf = path.join(logDir, 'nightly.log');
  fs.writeFileSync(nf, `[gap-nightly ${t(3600e3)}] wayback prefix lane: exit 0; cached 4\n  driver chatter\n${last}\n[gap-nightly ${t(60e3)}] done\n`);
  const nl = ownLogLines(nf, { own: NIGHTLY_LINE, chunkBytes: 7 });
  assert.equal(nl.length, 2, JSON.stringify(nl));
  assert.match(nl[0], /^\[gap-nightly .*cached 4$/); assert.match(nl[1], /^\[gap-nightly .*\] done$/);
  // a scan floor that cuts the oldest line keeps only the whole lines after it
  const cut = ownLogLines(file, { maxBytes: Buffer.byteLength(log) - 20 });
  assert.equal(cut.length, 2, JSON.stringify(cut.map((l) => l.slice(0, 60))));
  fs.rmSync(home, { recursive: true, force: true });
});

test('another live sweep still in passes counts as a final drain ahead; dead, finished or shard files never do (live 2026-12-10 01:00Z: 24d FAIL)', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-other-'));
  const gr = path.join(home, '.broadwayscore-state', 'gap-recovery');
  const qd = path.join(home, '.broadwayscore-state', 'wayback-prefix', 'queue');
  fs.mkdirSync(gr, { recursive: true }); fs.mkdirSync(qd, { recursive: true });
  fs.writeFileSync(path.join(qd, 'f0.json'), JSON.stringify(legacy(Q('variety.com/2016/legit/'), 's0')));
  const lock = (pid) => `${pid} ${JSON.stringify({ pid, procStart: 'Wed Dec  9 14:41:35 2026', label: 'gap-url-find-sweep', acquiredAt: new Date().toISOString() })}\n`;
  const put = (name, st, pid) => { fs.writeFileSync(path.join(gr, name), JSON.stringify(st)); if (pid) fs.writeFileSync(path.join(gr, `${name}.lock`), lock(pid)); };
  put('url-find-sweep-nowait.json', { sweepId: 'sweep-a', done: false }, 11591);
  put('url-find-sweep-old.json', { sweepId: 'sweep-b', done: true }, 222);
  put('url-find-sweep-dead.json', { sweepId: 'sweep-c', done: false }, 333);
  put('url-find-sweep-sweep-x-p1-s0.json', { slice: 1 }, null); // shard checkpoint: no lock, not a sweep
  const probe = { alive: (pid) => pid !== 333, startOf: () => 'Wed Dec  9 14:41:35 2026' };
  const { build, liveUnfinishedSweeps } = require('../backlog-forecast.js');
  assert.deepEqual(liveUnfinishedSweeps(gr, probe), ['url-find-sweep-nowait.json']);
  assert.deepEqual(liveUnfinishedSweeps(gr, { ...probe, startOf: () => 'Thu Dec 10 01:00:00 2026' }), []); // recycled pid
  fs.writeFileSync(path.join(gr, 'url-find-sweep-dead.json.lock'), ''); // mid-create: judged by its own fresh mtime
  assert.deepEqual(liveUnfinishedSweeps(gr, probe).sort(), ['url-find-sweep-dead.json', 'url-find-sweep-nowait.json']);
  assert.deepEqual(liveUnfinishedSweeps(gr, { ...probe, now: Date.now() + 60e3 }), ['url-find-sweep-nowait.json']); // empty and old: dead
  fs.writeFileSync(path.join(gr, 'url-find-sweep-dead.json.lock'), lock(333));
  const out = build({ home, now: Date.now(), sweepCode: '', drainH: 336, probe });
  assert.ok(out.notes.some((n) => /1 other sweep\(s\) still in passes \(url-find-sweep-nowait\.json\)/.test(n)), JSON.stringify(out.notes));
  assert.equal(out.results.find((r) => r.name === 'wayback-prefix-queue').measured.drainLeftH, 336);
  const none = build({ home, now: Date.now(), sweepCode: '', drainH: 336, probe: { ...probe, alive: () => false } });
  assert.equal(none.results.find((r) => r.name === 'wayback-prefix-queue').measured.drainLeftH, 0);
  fs.rmSync(home, { recursive: true, force: true });
});
