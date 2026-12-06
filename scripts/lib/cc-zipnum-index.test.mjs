// BRO-8822: Common Crawl lookups from the ZipNum files on data.commoncrawl.org.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const Z = require('./cc-zipnum-index.js');

test('toSurt: CC key form (www dropped, host reversed, lower-case, prefix star removed)', () => {
  assert.equal(Z.toSurt('https://www.nytimes.com/2019/03/*'), 'com,nytimes)/2019/03/');
  assert.equal(Z.toSurt('nytimes.com/*'), 'com,nytimes)/');
  assert.equal(Z.toSurt('nytimes.com'), 'com,nytimes)/');
  assert.equal(Z.toSurt('http://Variety.com:80/2024/Legit/'), 'com,variety)/2024/legit/');
  assert.equal(Z.toSurt('theatermania.com/broadway/reviews/*'), 'com,theatermania)/broadway/reviews/');
  assert.equal(Z.toSurt('host.co.uk:8080/a?b=1'), 'uk,co,host:8080)/a?b=1');
});

test('parseClusterLine: real cluster.idx line', () => {
  const l = 'com,nytimes)/2019/02/26/travel/travel-deals.html 20190322183846\tcdx-00109.gz\t5126324\t257855\t400995';
  assert.deepEqual(Z.parseClusterLine(l), { key: 'com,nytimes)/2019/02/26/travel/travel-deals.html 20190322183846', cdxFile: 'cdx-00109.gz', offset: 5126324, length: 257855 });
  assert.equal(Z.parseClusterLine('garbage'), null);
});

const E = (k, n) => ({ key: `${k} 20190101000000`, cdxFile: 'cdx-00001.gz', offset: n * 10, length: 10 });
test('blocksForPrefix: includes the block before the range and every block inside it', () => {
  const entries = [E('com,a)/x', 0), E('com,nytimes)/2019/02/z', 1), E('com,nytimes)/2019/03/b', 2), E('com,nytimes)/2019/03/q', 3), E('com,nytimes)/2019/04/a', 4)];
  const r = Z.blocksForPrefix(entries, 'com,nytimes)/2019/03/');
  assert.deepEqual(r.blocks.map((b) => b.offset), [10, 20, 30]);
  assert.equal(r.complete, true);
  // range runs off the end of what was read: incomplete, the caller reads further
  const r2 = Z.blocksForPrefix(entries.slice(0, 4), 'com,nytimes)/2019/03/');
  assert.equal(r2.complete, false);
  // prefix sorting before everything: no "previous" block
  assert.deepEqual(Z.blocksForPrefix(entries, 'aaa)/').blocks.map((b) => b.offset), []);
  // prefix with no block key inside: just the block that would hold it
  assert.deepEqual(Z.blocksForPrefix(entries, 'com,b)/').blocks.map((b) => b.offset), [0]);
});

test('findStartChunk: binary search over chunk first-keys', async () => {
  const keys = ['a)/', 'c)/', 'e)/', 'g)/', 'i)/', 'k)/', 'm)/'];
  const calls = [];
  const f = async (i) => { calls.push(i); return `${keys[i]} 2019`; };
  assert.equal(await Z.findStartChunk(keys.length, f, 'f)/'), 2);
  assert.ok(calls.length <= 4, `log-n probes, got ${calls.length}`);
  assert.equal(await Z.findStartChunk(keys.length, f, 'a)/'), 0);
  assert.equal(await Z.findStartChunk(keys.length, f, 'z)/'), 6);
  assert.equal(await Z.findStartChunk(keys.length, async (i) => (i === 3 ? null : `${keys[i]} 1`), 'h)/'), 2);
});

const blockLine = (surt, url, status = '200') => `${surt} 20190321054531 ${JSON.stringify({ url, mime: 'text/html', status, digest: 'X' })}`;
test('matchBlockLines: prefix + regex filter + exact', () => {
  const text = [
    blockLine('com,nytimes)/2019/02/28/x.html', 'https://www.nytimes.com/2019/02/28/x.html'),
    blockLine('com,nytimes)/2019/03/01/theater/hadestown-review.html', 'https://www.nytimes.com/2019/03/01/theater/hadestown-review.html'),
    blockLine('com,nytimes)/2019/03/02/arts/other.html', 'https://www.nytimes.com/2019/03/02/arts/other.html', '301'),
    'broken line',
  ].join('\n');
  const all = Z.matchBlockLines(text, 'com,nytimes)/2019/03/');
  assert.deepEqual(all.map((r) => r.status), ['200', '301']);
  const f = Z.matchBlockLines(text, 'com,nytimes)/2019/03/', { filterRe: /.*Hadestown.*/i });
  assert.equal(f.length, 1); assert.equal(f[0].timestamp, '20190321054531');
  assert.equal(Z.matchBlockLines(text, 'com,nytimes)/2019/02/28/x.html', { exact: true }).length, 1);
});

test('parseCcIndexQuery: the url gap-url-find builds', () => {
  const q = `https://index.commoncrawl.org/CC-MAIN-2019-13-index?url=${encodeURIComponent('nytimes.com/2019/03/*')}&output=json&filter=~url:.*hadestown.*&fl=url,timestamp,status&limit=200`;
  const p = Z.parseCcIndexQuery(q);
  assert.equal(p.collection, 'CC-MAIN-2019-13'); assert.equal(p.url, 'nytimes.com/2019/03/*'); assert.equal(p.prefix, true); assert.equal(p.limit, 200);
  assert.ok(p.filterRe.test('https://x/hadestown-review')); assert.ok(!p.filterRe.test('https://x/other'));
  assert.equal(Z.parseCcIndexQuery('https://index.commoncrawl.org/collinfo.json'), null);
});

test('collectionsFromCrawlIds: collinfo-shaped list from crawl-data page', () => {
  const html = '<a href="./CC-MAIN-2026-47/index.html">CC-MAIN-2026-47</a><a href="./CC-MAIN-2019-13/">CC-MAIN-2019-13</a><a>CC-MAIN-2012</a><a>CC-MAIN-2008-2009</a>';
  const l = Z.collectionsFromCrawlIds(html);
  assert.deepEqual(l.map((c) => c.id), ['CC-MAIN-2026-47', 'CC-MAIN-2019-13']);
  const c = l[1];
  assert.equal(c['cdx-api'], 'https://index.commoncrawl.org/CC-MAIN-2019-13-index');
  // the real CC-MAIN-2019-13 ran 2019-03-18..2019-03-26: inside the derived window
  assert.ok(Date.parse(c.from) <= Date.parse('2019-03-18') && Date.parse(c.to) >= Date.parse('2019-03-26'), `${c.from} ${c.to}`);
});

// A synthetic crawl: cluster.idx (many small chunks worth of lines) + a cdx file of gzip members, served by a fake range fetch.
function fakeCrawl(nBlocks = 400) {
  const members = []; const idxLines = []; let off = 0;
  const pad = (n) => String(n).padStart(5, '0');
  for (let b = 0; b < nBlocks; b++) {
    const lines = [];
    for (let k = 0; k < 5; k++) {
      const n = b * 5 + k;
      const host = n < 1000 ? 'com,alpha)' : n < 1015 ? 'com,nytimes)' : 'com,zeta)';
      const slug = host === 'com,nytimes)' ? `/2019/03/${pad(n)}-${n === 1007 ? 'hadestown-review' : 'story'}.html` : `/p/${pad(n)}`;
      const url = `https://www.${host.slice(4, -1)}.com${slug}`;
      lines.push(blockLine(`${host}${slug}`, url));
    }
    const gz = zlib.gzipSync(lines.join('\n') + '\n');
    idxLines.push(`${lines[0].split(' ').slice(0, 2).join(' ')}\tcdx-00001.gz\t${off}\t${gz.length}\t${b + 1}`);
    members.push(gz); off += gz.length;
  }
  const idx = Buffer.from(idxLines.join('\n') + '\n', 'latin1');
  const cdx = Buffer.concat(members);
  let reads = 0;
  const fetchRange = async (u, s, e) => {
    if (/cluster\.idx$/.test(u)) reads++;
    const src = /cluster\.idx$/.test(u) ? idx : cdx;
    return { buf: src.subarray(s, Math.min(e, src.length - 1) + 1), total: src.length };
  };
  return { fetchRange, idx, reads: () => reads };
}

test('lookup: chunked binary search + block range reads find the prefix entries (chunk size forced small)', async () => {
  const crawl = fakeCrawl();
  const realChunk = Z.CHUNK;
  assert.ok(crawl.idx.length > 3 * 1024, 'fixture spans several 1KB windows');
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cczip-'));
  const recs = await Z.lookup({ collection: 'CC-MAIN-2019-13', url: 'nytimes.com/2019/03/*', filterRe: /hadestown/i }, { fetchRange: crawl.fetchRange, cacheDir, chunkSize: 1024 });
  assert.deepEqual(recs.map((r) => r.url), ['https://www.nytimes.com/2019/03/01007-hadestown-review.html']);
  const all = await Z.lookup({ collection: 'CC-MAIN-2019-13', url: 'nytimes.com/2019/03/*' }, { fetchRange: crawl.fetchRange, cacheDir, chunkSize: 1024 });
  assert.equal(all.length, 15);
  const none = await Z.lookup({ collection: 'CC-MAIN-2019-13', url: 'nytimes.com/2020/*' }, { fetchRange: crawl.fetchRange, cacheDir, chunkSize: 1024 });
  assert.equal(none.length, 0);
  assert.equal(realChunk, 65536);
  // a repeat lookup reads cluster.idx chunks only from the disk cache (a fresh reader, as in a new process)
  const before = crawl.reads();
  assert.ok(before >= 3, `binary search really ran over several chunks (${before} reads)`);
  const again = await Z.lookup({ collection: 'CC-MAIN-2019-13', url: 'nytimes.com/2019/03/*' }, { fetchRange: crawl.fetchRange, cacheDir, chunkSize: 1024 });
  assert.equal(again.length, 15);
  assert.equal(crawl.reads() - before, 0, 'cluster.idx served from the per-crawl cache');
  // a too-broad prefix with a small limit is answered from its first blocks (the index server stops at limit too)
  const z = await Z.lookup({ collection: 'CC-MAIN-2019-13', url: 'zeta.com/*', limit: 3 }, { fetchRange: crawl.fetchRange, cacheDir, chunkSize: 1024 });
  assert.equal(z.length, 3);
  fs.rmSync(cacheDir, { recursive: true, force: true });
});

test('lookup: a prefix spanning more than maxBlocks blocks is a typed unsearched error, not "nothing"', async () => {
  const crawl = fakeCrawl();
  await assert.rejects(Z.lookup({ collection: 'CC-MAIN-2019-13', url: 'alpha.com/*' }, { fetchRange: crawl.fetchRange, cacheDir: null, maxBlocks: 10, chunkSize: 1024 }),
    (e) => e.ccTooBroad === true && e.status === 413);
});

test('answerIndexQuery: output=json lines the gap-url-find parser reads', async () => {
  const crawl = fakeCrawl();
  const q = `https://index.commoncrawl.org/CC-MAIN-2019-13-index?url=${encodeURIComponent('nytimes.com/2019/03/*')}&output=json&filter=~url:.*hadestown.*&fl=url,timestamp,status&limit=200`;
  const txt = await Z.answerIndexQuery(q, { fetchRange: crawl.fetchRange, cacheDir: null, chunkSize: 1024 });
  const j = JSON.parse(txt);
  assert.equal(j.url, 'https://www.nytimes.com/2019/03/01007-hadestown-review.html'); assert.equal(j.status, '200');
});

test('ship-check: a missing index file is an error (status 502), never an empty "no captures" answer', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('nope', { status: 404 });
  try {
    await assert.rejects(Z.lookup({ collection: 'CC-MAIN-2099-01', url: 'x.com/*' }, { cacheDir: null }), (e) => e.status === 502 && /^HTTP 502 /.test(e.message));
  } finally { globalThis.fetch = realFetch; }
});

test('ship-check: one deadline covers the whole lookup', async () => {
  const crawl = fakeCrawl();
  const slow = async (u, s, e, o) => { await new Promise((r) => setTimeout(r, 30)); return crawl.fetchRange(u, s, e, o); };
  await assert.rejects(Z.lookup({ collection: 'CC-MAIN-2019-13', url: 'nytimes.com/2019/03/*' }, { fetchRange: slow, cacheDir: null, chunkSize: 1024, timeoutMs: 600 }), (e) => e.name === 'TimeoutError');
  // the per-read timeout handed to fetchRange never exceeds what is left
  const seen = [];
  await Z.lookup({ collection: 'CC-MAIN-2019-13', url: 'nytimes.com/2019/03/*' }, { fetchRange: (u, s, e, o) => { seen.push(o.timeoutMs); return crawl.fetchRange(u, s, e); }, cacheDir: null, chunkSize: 1024, timeoutMs: 5000 });
  assert.ok(seen.length && seen.every((t) => t <= 5000), String(seen));
});

test('ship-check: filter negation (!) and a corrupt block', async () => {
  const p = Z.parseCcIndexQuery('https://index.commoncrawl.org/CC-MAIN-2019-13-index?url=x.com/*&filter=!status:404');
  assert.equal(p.statusRe.test('404'), false); assert.equal(p.statusRe.test('200'), true);
  const crawl = fakeCrawl();
  const bad = async (u, s, e) => (/cluster\.idx$/.test(u) ? crawl.fetchRange(u, s, e) : { buf: Buffer.from('not gzip'), total: 1 });
  await assert.rejects(Z.lookup({ collection: 'CC-MAIN-2019-13', url: 'nytimes.com/2019/03/*' }, { fetchRange: bad, cacheDir: null, chunkSize: 1024 }), (e) => e.status === 502);
});

// BRO-8827 part 4: the whole-file cluster.idx cache grew to 11 GB and starved the dispatcher's disk reservation.
test('cluster.idx cache never exceeds its cap (oldest-used evicted) and the free floor sits above the dispatch reservation', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-idx-cap-'));
  const MB = 2 ** 20;
  const body = (n) => { const line = 'com,example)/ 20240101000000\tcdx-00000.gz\t0\t100\t1\n'; return Buffer.from(line.repeat(Math.ceil(n / line.length)).slice(0, n)); };
  const fetchImpl = async () => { const b = body(60 * MB); return new Response(b, { status: 200, headers: { 'content-length': String(b.length) } }); };
  const cap = 150 * MB; // room for 2 files of 60MB
  const opts = { idxDir: dir, fetchImpl, minFreeBytes: 0, maxBytes: cap, evictIdleMs: 0 };
  const size = () => Z.listIdxCache(dir).reduce((n, x) => n + x.size, 0);
  for (const c of ['CC-MAIN-2024-10', 'CC-MAIN-2024-18', 'CC-MAIN-2024-22', 'CC-MAIN-2024-26']) {
    const f = await Z.ensureClusterIdx(c, opts);
    assert.ok(f && fs.existsSync(f), c);
    assert.ok(size() <= cap, `cache ${size() / MB}MB over the ${cap / MB}MB cap after ${c}`);
    await new Promise((r) => setTimeout(r, 15)); // distinct use times
  }
  const left = Z.listIdxCache(dir).map((x) => path.basename(x.file)).sort();
  assert.deepEqual(left, ['CC-MAIN-2024-22.idx', 'CC-MAIN-2024-26.idx'], 'oldest-used crawls evicted first');
  // no thrash: with both cached crawls in recent use, a new crawl is not downloaded (range reads), nothing evicted
  assert.equal(await Z.ensureClusterIdx('CC-MAIN-2024-28', { ...opts, evictIdleMs: 3600000 }), null);
  assert.deepEqual(Z.listIdxCache(dir).map((x) => path.basename(x.file)).sort(), left);
  // a pre-existing oversized cache (an older build's 11 GB) shrinks on the next call, a cache HIT included
  fs.writeFileSync(path.join(dir, 'CC-MAIN-2020-05.idx'), body(100 * MB));
  const t = new Date(Date.now() - 86400000); fs.utimesSync(path.join(dir, 'CC-MAIN-2020-05.idx'), t, t);
  assert.ok(await Z.ensureClusterIdx('CC-MAIN-2024-26', { ...opts, evictIdleMs: 3600000 }));
  assert.ok(size() <= cap);
  // cap 0 = no whole-file cache at all
  assert.equal(await Z.ensureClusterIdx('CC-MAIN-2024-26', { ...opts, maxBytes: 0 }), null);
  assert.equal(size(), 0);
  // the default cap is small (2 GB), and the free-disk floor is read from bsc-runner's dispatch floor, above it
  assert.ok(Z.IDX_MAX_BYTES({}) <= 2 * 2 ** 30);
  const floorGiB = require('./dispatch-disk-floor.js').parseDispatchFloorGB(undefined, () => {});
  assert.ok(Z.idxMinFreeBytes({}) > (floorGiB + 4) * 2 ** 30, 'floor above dispatch floor + one worktree');
  assert.ok(Z.idxMinFreeBytes({ BSC_DISPATCH_DISK_FLOOR_GB: '30' }) > 34 * 2 ** 30, 'follows the dispatcher setting');
  fs.rmSync(dir, { recursive: true, force: true });
});
