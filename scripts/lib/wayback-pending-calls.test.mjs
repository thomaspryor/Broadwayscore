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
