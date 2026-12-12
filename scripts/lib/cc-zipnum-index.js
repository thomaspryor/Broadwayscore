'use strict';
/**
 * BRO-8822: Common Crawl URL-index lookups served from the ZipNum CDX FILES on
 * data.commoncrawl.org, for when index.commoncrawl.org will not answer (it
 * refuses this Mac's IP at connect, and through ScrapingBee it 503/504s).
 *
 * Layout per crawl (cc-index/collections/<CC-MAIN-YYYY-WW>/indexes/):
 *   cluster.idx   sorted text, one line per ~3000-entry block:
 *                 "<surt key> <timestamp>\t<cdx-NNNNN.gz>\t<offset>\t<length>\t<seq>"  (~100-200MB)
 *   cdx-NNNNN.gz  concatenated gzip members; one member = one block of
 *                 "<surt key> <timestamp> <json>" lines
 *
 * A lookup binary-searches cluster.idx with HTTP range reads of fixed 64KB
 * chunks (never the whole file; chunks are cached on disk per crawl, so the top
 * of the search is shared by every lookup), takes the blocks whose key range
 * can hold the SURT prefix, range-reads and gunzips them, and filters lines.
 * The answer is the same "one JSON object per line" text the index server
 * gives for output=json, so gap-url-find's parser is unchanged.
 */
const zlib = require('zlib');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { tryAcquireFileLock } = require('./file-lock');

const DATA_BASE = 'https://data.commoncrawl.org';
const CHUNK = 65536;
const DEFAULT_MAX_BLOCKS = Number(process.env.CC_ZIPNUM_MAX_BLOCKS || 120); // ~25-30MB of gzip per query at most
const BLOCK_CONCURRENCY = 6;
const DEFAULT_CACHE_DIR = path.join(os.homedir(), '.broadwayscore-state', 'cc-zipnum-cache');
// BRO-8826: each crawl's whole cluster.idx, downloaded once (under a lock, so N shards do not all fetch ~150MB) and read locally.
const DEFAULT_IDX_DIR = path.join(os.homedir(), '.broadwayscore-state', 'cc-cluster-idx');
const IDX_LOCK_STALE_MS = 3 * 60000; // the downloader touches its lock every 30s
const IDX_WAIT_MS = 20 * 60000;

// ------------------------------------------------------------------ pure parts

/**
 * SURT form of a url or url prefix, as Common Crawl keys it: scheme and a
 * leading "www." dropped, host labels reversed and comma-joined, ")" then the
 * path, all lower-case. A trailing "*" (prefix query) is removed. Pure.
 *   "https://www.nytimes.com/2019/03/*" -> "com,nytimes)/2019/03/"
 *   "nytimes.com"                       -> "com,nytimes)/"
 */
function toSurt(u) {
  let s = String(u || '').trim().replace(/\*$/, '');
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
  const slash = s.search(/[/?#]/);
  let hostPort = slash < 0 ? s : s.slice(0, slash);
  let rest = slash < 0 ? '/' : s.slice(slash);
  if (!rest.startsWith('/')) rest = `/${rest}`;
  rest = rest.replace(/#.*$/, '');
  hostPort = hostPort.toLowerCase().replace(/^.*@/, '');
  let [host, port] = hostPort.split(':');
  host = host.replace(/\.$/, '').replace(/^www\d*\./, '');
  if (port === '80' || port === '443') port = '';
  const rev = host.split('.').filter(Boolean).reverse().join(',');
  return `${rev}${port ? `:${port}` : ''})${rest.toLowerCase()}`;
}

/** One cluster.idx line -> {key, cdxFile, offset, length} (key is "surt timestamp"), or null. Pure. */
function parseClusterLine(line) {
  const p = String(line || '').split('\t');
  if (p.length < 4) return null;
  const offset = Number(p[2]); const length = Number(p[3]);
  if (!p[1] || !Number.isFinite(offset) || !Number.isFinite(length)) return null;
  return { key: p[0], cdxFile: p[1], offset, length };
}

/** The key's SURT part (before the timestamp). Pure. */
const surtOf = (key) => String(key || '').split(' ')[0];

/**
 * The blocks (from sorted, parsed cluster lines) that can hold entries whose
 * SURT starts with `prefix` (exact: equals it). The block before the first
 * in-range key is included (its tail may hold the first matches). Pure.
 * @returns {{blocks:object[], complete:boolean}} complete=false when `entries`
 *   ended while still inside the range (the caller reads more of cluster.idx).
 */
function blocksForPrefix(entries, prefix, { exact = false } = {}) {
  const inRange = (e) => (exact ? surtOf(e.key) === prefix : surtOf(e.key).startsWith(prefix));
  // first entry whose surt is >= prefix (binary search on the sorted list)
  let lo = 0; let hi = entries.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (surtOf(entries[mid].key) < prefix) lo = mid + 1; else hi = mid; }
  const blocks = [];
  if (lo > 0) blocks.push(entries[lo - 1]);
  let i = lo;
  for (; i < entries.length && inRange(entries[i]); i++) blocks.push(entries[i]);
  return { blocks, complete: i < entries.length };
}

/**
 * Index of the last chunk whose first full line's surt is < target, given a
 * function returning that key for chunk i (null = no full line in it). Chunk 0
 * when none is. Async; O(log n) calls. Exported for tests.
 */
async function findStartChunk(nChunks, firstKeyOf, target) {
  let lo = 0; let hi = nChunks - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const k = await firstKeyOf(mid);
    if (k != null && surtOf(k) < target) lo = mid; else hi = mid - 1;
  }
  return lo;
}

/** First complete line of a chunk's text (chunk 0 starts at a line; others after the first newline). Pure. */
function firstFullLine(text, chunkIdx) {
  const s = String(text || '');
  const start = chunkIdx === 0 ? 0 : s.indexOf('\n') + 1;
  if (chunkIdx !== 0 && start === 0) return null;
  const end = s.indexOf('\n', start);
  if (end < 0) return null;
  return s.slice(start, end);
}

/**
 * Lines of one decompressed block that match, as the index server's output=json
 * objects (url, timestamp, status, mime). Pure.
 */
function matchBlockLines(text, prefix, { exact = false, filterRe = null, statusRe = null } = {}) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    if (!line) continue;
    const sp1 = line.indexOf(' ');
    const sp2 = line.indexOf(' ', sp1 + 1);
    if (sp1 < 0 || sp2 < 0) continue;
    const surt = line.slice(0, sp1);
    if (exact ? surt !== prefix : !surt.startsWith(prefix)) continue;
    let j; try { j = JSON.parse(line.slice(sp2 + 1)); } catch { continue; }
    const rec = { url: j.url, timestamp: line.slice(sp1 + 1, sp2), status: j.status, mime: j.mime };
    if (filterRe && !filterRe.test(rec.url || '')) continue;
    if (statusRe && !statusRe.test(String(rec.status || ''))) continue;
    out.push(rec);
  }
  return out;
}

/**
 * Read an index.commoncrawl.org query url into its parts. Pure.
 * Supports url=<u or prefix/*>, matchType=prefix, filter=~url:<re> / =status:<v>, limit.
 */
function parseCcIndexQuery(q) {
  let u; try { u = new URL(q); } catch { return null; }
  const m = u.pathname.match(/^\/(CC-MAIN-\d{4}-\d{2})-index\/?$/);
  if (!m) return null;
  const url = u.searchParams.get('url') || '';
  const prefix = /\*$/.test(url) || u.searchParams.get('matchType') === 'prefix';
  let filterRe = null; let statusRe = null;
  for (const f of u.searchParams.getAll('filter')) {
    const fm = f.match(/^([~=!]*)(url|status):(.*)$/);
    if (!fm) continue;
    const re0 = fm[1].includes('~') ? new RegExp(fm[3], 'i') : new RegExp(`^${fm[3].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
    const re = fm[1].includes('!') ? { test: (v) => !re0.test(v) } : re0; // '!' negates, as on the index server
    if (fm[2] === 'url') filterRe = re; else statusRe = re;
  }
  const limit = Number(u.searchParams.get('limit')) || 0;
  return { collection: m[1], url, prefix, filterRe, statusRe, limit };
}

/** ISO-week Monday (UTC ms) of a year + week. Pure. */
function isoWeekMonday(y, w) {
  const jan4 = Date.UTC(y, 0, 4);
  const dow = (new Date(jan4).getUTCDay() + 6) % 7;
  return jan4 - dow * 86400000 + (w - 1) * 7 * 86400000;
}

/**
 * collinfo.json-shaped list from the crawl ids on data.commoncrawl.org/crawl-data/
 * (the index server's collinfo.json is unreachable from here). A crawl named
 * CC-MAIN-YYYY-WW ran in about the two weeks before ISO week WW ended. Newest first, like collinfo. Pure.
 */
function collectionsFromCrawlIds(text) {
  const ids = [...new Set(String(text || '').match(/CC-MAIN-(?:19|20)\d{2}-\d{2}\b/g) || [])];
  const day = (t) => new Date(t).toISOString().slice(0, 10);
  return ids.map((id) => {
    const [, y, w] = id.match(/CC-MAIN-(\d{4})-(\d{2})/);
    const mon = isoWeekMonday(Number(y), Number(w));
    return { id, name: id, 'cdx-api': `https://index.commoncrawl.org/${id}-index`, from: `${day(mon - 14 * 86400000)}T00:00:00`, to: `${day(mon + 7 * 86400000)}T00:00:00`, source: 'data.commoncrawl.org' };
  }).sort((a, b) => (a.id < b.id ? 1 : -1));
}

// ------------------------------------------------------------------ IO parts

/** HTTP range read -> {buf, total}. Errors carry .status (5xx/429 retry upstream). */
async function defaultFetchRange(url, start, end, { timeoutMs = 60000, maxWaitMs = timeoutMs, onWait = null } = {}) {
  // BRO-8826: every data.commoncrawl.org read takes a slot from the shared cross-process limiter.
  // BRO-8862: the queue wait is reported (onWait) so the caller's deadline is extended by it, not spent on it.
  const r = await require('./archive-rate-limiter').rateLimitedFetch(url, { headers: { Range: `bytes=${start}-${end}`, 'User-Agent': 'BroadwayScorecard/1.0 (cc-zipnum)' } }, { timeoutMs, maxWaitMs, onWait });
  if (r.status !== 206 && r.status !== 200) {
    // A missing index FILE is never "no captures" (gap-url-find reads a Common Crawl 404 that way): report it as a 502.
    const st = r.status === 404 ? 502 : r.status;
    const e = new Error(`HTTP ${st} data.commoncrawl.org${r.status === 404 ? ' index file missing' : ''}`); e.status = st; throw e;
  }
  const buf = Buffer.from(await r.arrayBuffer());
  const cr = r.headers.get('content-range') || '';
  const total = Number((cr.match(/\/(\d+)$/) || [])[1]) || (r.status === 200 ? buf.length : null);
  if (r.status === 200 && end - start + 1 < buf.length) return { buf: buf.subarray(start, end + 1), total };
  return { buf, total };
}

/**
 * Path of the whole cluster.idx for `collection` on local disk, downloading it first if absent. One process downloads
 * (O_EXCL lock, heartbeat, stream to <crawl>.idx.<pid>.part, size-checked against content-length, atomic rename); the
 * others poll for the final file. Resolves the path, or null when the download failed (callers fall back to range reads).
 */
// BRO-8827 part 4: the whole-file cache grew to 11 GB (~65 crawls x 160-180MB) and starved the dispatcher's disk
// reservation (refused 14 times in 2.5h). Two guards: a hard total size cap (oldest-used files evicted first), and a
// free-disk floor that sits ABOVE what bsc-runner reserves for a dispatch (its floor + one worktree + slack).
const IDX_MAX_BYTES = (env = process.env) => Number(env.CC_IDX_MAX_GB || 2) * 2 ** 30;
function idxMinFreeBytes(env = process.env) {
  if (env.CC_IDX_MIN_FREE_GB) return Number(env.CC_IDX_MIN_FREE_GB) * 2 ** 30;
  // Never require('./bsc-runner') here: it drags ~18K files into the Vercel detect-route trace (BRO-8827).
  const dispatchFloor = require('./dispatch-disk-floor').parseDispatchFloorGB(env.BSC_DISPATCH_DISK_FLOOR_GB, () => {});
  return (dispatchFloor + 4 /* one worktree, bsc-runner sizeGiB */ + 4 /* slack */) * 2 ** 30;
}
/** Cached cluster.idx files, oldest-used first ({file, size, usedMs}). */
function listIdxCache(idxDir) {
  let names = []; try { names = fs.readdirSync(idxDir).filter((n) => n.endsWith('.idx') || n.endsWith('.part')); } catch { return []; }
  return names.map((n) => { const f = path.join(idxDir, n); try { const st = fs.statSync(f); return { file: f, size: st.size, usedMs: Math.max(st.mtimeMs, st.atimeMs) }; } catch { return null; } })
    .filter(Boolean).sort((a, b) => a.usedMs - b.usedMs);
}
/**
 * Evict oldest-used files until the cache plus `incomingBytes` fits `maxBytes`. Returns the evicted paths.
 * A file another process has open stays readable (unlink keeps the inode), so eviction never breaks a reader.
 */
// Only files idle this long are evicted to make room: a sweep cycling through more crawls than fit would otherwise
// re-download ~170MB per lookup (thrash). With no idle file to evict, the new crawl uses range reads instead.
const IDX_EVICT_IDLE_MS = 6 * 3600000;
function evictIdxCache(idxDir, { maxBytes = IDX_MAX_BYTES(), incomingBytes = 0, keep = null, idleMs = IDX_EVICT_IDLE_MS, now = Date.now() } = {}) {
  const files = listIdxCache(idxDir);
  let total = files.reduce((n, x) => n + x.size, 0);
  const out = [];
  const over = () => total + incomingBytes > maxBytes;
  // A cache over the cap with nothing incoming (an older build's 11 GB, a lowered cap) sheds oldest-used regardless of idle.
  const force = incomingBytes === 0;
  for (const x of files) {
    if (!over()) break;
    if ((keep && x.file === keep) || x.file.endsWith('.part')) continue; // an in-flight download is counted, never deleted
    if (!force && now - x.usedMs < idleMs) break; // sorted oldest-used first: the rest are hotter still
    try { fs.unlinkSync(x.file); total -= x.size; out.push(x.file); } catch { /* raced: gone */ }
  }
  return { evicted: out, fits: !over() };
}
const touchUsed = (f) => { try { const t = new Date(); fs.utimesSync(f, t, t); } catch { /* read-only: LRU by mtime only */ } };

async function ensureClusterIdx(collection, { idxDir = DEFAULT_IDX_DIR, fetchImpl = null, waitMs = IDX_WAIT_MS, pollMs = 1000, timeoutMs = 20 * 60000, minFreeBytes = idxMinFreeBytes(), maxBytes = IDX_MAX_BYTES(), evictIdleMs = IDX_EVICT_IDLE_MS } = {}) {
  const final = path.join(idxDir, `${collection}.idx`);
  const lock = `${final}.lock`;
  const have = () => { try { return fs.statSync(final).size > 0; } catch { return false; } };
  // A cap smaller than one file (CC_IDX_MAX_GB=0) means no whole-file cache: range reads only.
  if (maxBytes < 50 * 2 ** 20) { evictIdxCache(idxDir, { maxBytes: 0 }); return null; }
  // A cache already over the cap (an older build, a lowered cap) shrinks first, on hits too.
  evictIdxCache(idxDir, { maxBytes, keep: final });
  if (have()) { touchUsed(final); return final; }
  fs.mkdirSync(idxDir, { recursive: true });
  // Each crawl's cluster.idx is 50-250MB and a backlog sweep touches ~30 crawls: below the floor, fall back to range reads.
  try { const st = fs.statfsSync(idxDir); if (st.bavail * st.bsize < minFreeBytes) return null; } catch { /* statfs unsupported: proceed */ }
  const t0 = Date.now();
  while (!have()) {
    const release = tryAcquireFileLock(lock, { staleMs: 0, abandonedMs: IDX_LOCK_STALE_MS });
    if (!release) {
      if (Date.now() - t0 > waitMs) return null;
      await new Promise((r) => setTimeout(r, pollMs));
      continue;
    }
    const part = `${final}.${process.pid}.part`;
    const beat = setInterval(() => { try { const t = new Date(); fs.utimesSync(lock, t, t); } catch { /* */ } }, 30000);
    try {
      if (have()) return final; // another process finished between our check and the lock
      const url = `${DATA_BASE}/cc-index/collections/${collection}/indexes/cluster.idx`;
      const doFetch = fetchImpl || ((u, init) => require('./archive-rate-limiter').rateLimitedFetch(u, init, { timeoutMs }));
      const r = await doFetch(url, { headers: { 'User-Agent': 'BroadwayScorecard/1.0 (cc-zipnum)', 'Accept-Encoding': 'identity' }, signal: fetchImpl ? AbortSignal.timeout(timeoutMs) : undefined });
      if (!r.ok || !r.body) return null;
      const want = Number(r.headers.get('content-length')) || 0;
      // Make room under the cap before writing (an unknown length is budgeted at 250MB, the largest cluster.idx seen).
      if (want > maxBytes) return null;
      if (!evictIdxCache(idxDir, { maxBytes, incomingBytes: want || 250 * 2 ** 20, idleMs: evictIdleMs }).fits) { try { await r.body.cancel(); } catch { /* */ } return null; } // full of hot crawls: range reads
      const { Readable } = require('stream');
      const { pipeline } = require('stream/promises');
      await pipeline(Readable.fromWeb(r.body), fs.createWriteStream(part));
      const got = fs.statSync(part).size;
      if (!got || (want && got !== want)) { fs.unlinkSync(part); return null; } // truncated download: never promote it
      // Content check: an HTTP-200 error page of the right length is not an index. The first line must be a cluster.idx line.
      const fd2 = fs.openSync(part, 'r'); const head = Buffer.alloc(4096); const n = fs.readSync(fd2, head, 0, 4096, 0); fs.closeSync(fd2);
      if (!parseClusterLine(head.toString('latin1', 0, n).split('\n')[0])) { fs.unlinkSync(part); return null; }
      fs.renameSync(part, final);
      evictIdxCache(idxDir, { maxBytes, keep: final, idleMs: 0 }); // an unknown-length download that overshot: trim the oldest others
      return final;
    } catch { try { fs.unlinkSync(part); } catch { /* */ } return null; } finally {
      clearInterval(beat); release();
    }
  }
  return final;
}

/** A chunk reader over the local whole-file cluster.idx (same interface as makeChunkReader). */
function makeLocalChunkReader(file, chunkSize = CHUNK) {
  const total = fs.statSync(file).size;
  const fd = fs.openSync(file, 'r');
  const mem = new Map();
  async function chunk(i) {
    if (mem.has(i)) return mem.get(i);
    const start = i * chunkSize;
    const len = Math.max(0, Math.min(chunkSize, total - start));
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, start);
    const t = buf.toString('latin1');
    mem.set(i, t);
    return t;
  }
  return { chunk, size: async () => total, close: () => { try { fs.closeSync(fd); } catch { /* */ } } };
}

function makeChunkReader({ collection, fetchRange = defaultFetchRange, cacheDir = DEFAULT_CACHE_DIR, chunkSize = CHUNK }) {
  const dir = cacheDir ? path.join(cacheDir, chunkSize === CHUNK ? collection : `${collection}-c${chunkSize}`) : null;
  const url = `${DATA_BASE}/cc-index/collections/${collection}/indexes/cluster.idx`;
  const mem = new Map();
  let total = null;
  const sizeFile = dir && path.join(dir, 'size');
  if (sizeFile) { try { total = Number(fs.readFileSync(sizeFile, 'utf8')) || null; } catch { /* first use */ } }
  async function chunk(i) {
    if (mem.has(i)) return mem.get(i);
    const f = dir && path.join(dir, `c${i}.txt`);
    if (f && total) { try { const t = fs.readFileSync(f, 'latin1'); mem.set(i, t); return t; } catch { /* not cached */ } }
    const start = i * chunkSize;
    const end = total ? Math.min(total - 1, start + chunkSize - 1) : start + chunkSize - 1;
    const got = await fetchRange(url, start, end);
    if (got.total && !total) { total = got.total; if (sizeFile) { try { fs.mkdirSync(dir, { recursive: true }); const staging = `${sizeFile}.${process.pid}.part`; fs.writeFileSync(staging, String(total)); fs.renameSync(staging, sizeFile); } catch { /* cache is best effort */ } } }
    const t = got.buf.toString('latin1');
    mem.set(i, t);
    // tmp + rename: the sweep's parallel shards share this cache and must never read a half-written chunk
    if (f) { try { fs.mkdirSync(dir, { recursive: true }); const staging = `${f}.${process.pid}.part`; fs.writeFileSync(staging, t, 'latin1'); fs.renameSync(staging, f); } catch { /* best effort */ } }
    return t;
  }
  async function size() { if (!total) await chunk(0); return total; }
  return { chunk, size };
}

/**
 * Look a url / url prefix up in one crawl's index. Returns the matching records
 * (url, timestamp, status, mime). Throws {status:413, ccTooBroad} when the
 * prefix spans more than maxBlocks blocks (an unsearched query, not "nothing").
 */
async function lookup({ collection, url, prefix = /\*$/.test(url), filterRe = null, statusRe = null, limit = 0 },
  { fetchRange = defaultFetchRange, cacheDir = DEFAULT_CACHE_DIR, maxBlocks = DEFAULT_MAX_BLOCKS, timeoutMs = 60000, chunkSize = CHUNK, idxDir = DEFAULT_IDX_DIR, ensureIdx = null, onWait = null, maxWaitMs = undefined } = {}) {
  // BRO-8826: the whole cluster.idx on local disk (first lookup per crawl downloads it once, outside this lookup's deadline,
  // so a cached lookup fits the method budget). Only on the real network route: injected fetchers (tests) keep range reads.
  const ensure = ensureIdx || (fetchRange === defaultFetchRange ? ensureClusterIdx : null);
  const localFile = ensure ? await ensure(collection, { idxDir }) : null;
  // One deadline for the whole lookup (the caller's per-query budget), not a fresh timeout per range read.
  // BRO-8862: time queued behind the shared limiter extends it (and is reported up through onWait); maxWaitMs bounds that queue.
  // The queue allowance is one total for the whole lookup (ship-check: per read it let many waits add up past the caller's cap).
  let deadline = Date.now() + timeoutMs;
  let waitLeft = maxWaitMs != null ? maxWaitMs : timeoutMs;
  const waited = (w) => { deadline += w; waitLeft = Math.max(0, waitLeft - w); if (onWait) onWait(w); };
  const timed = (fn) => (u, a, b) => {
    const left = deadline - Date.now();
    if (left < 500) throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
    return fn(u, a, b, { timeoutMs: Math.min(60000, left), maxWaitMs: waitLeft, onWait: waited });
  };
  fetchRange = timed(fetchRange);
  const target = toSurt(url);
  const exact = !prefix;
  // BRO-8827: another process may evict the file between ensure and open: fall back to range reads, never an error.
  let reader = null;
  if (localFile) { try { reader = makeLocalChunkReader(localFile, chunkSize); } catch { reader = null; } }
  if (!reader) reader = makeChunkReader({ collection, fetchRange, cacheDir, chunkSize });
  try { return await lookupWith(reader, { collection, target, exact, limit, filterRe, statusRe, maxBlocks, chunkSize, fetchRange }); } finally { if (reader.close) reader.close(); }
}

async function lookupWith(reader, { collection, target, exact, limit, filterRe, statusRe, maxBlocks, chunkSize, fetchRange }) {
  const total = await reader.size();
  if (!total) throw Object.assign(new Error(`cluster.idx size unknown for ${collection}`), { status: 502 });
  const nChunks = Math.ceil(total / chunkSize);
  const firstKeyOf = async (i) => { const l = firstFullLine(await reader.chunk(i), i); const p = l && parseClusterLine(l); return p ? p.key : null; };
  const start = await findStartChunk(nChunks, firstKeyOf, target);
  // Read chunks from `start` until the range closes.
  let text = '';
  let blocks = [];
  for (let i = start; i < nChunks; i++) {
    const t = await reader.chunk(i);
    text += i === start && i !== 0 ? t.slice(t.indexOf('\n') + 1) : t;
    const lastNl = text.lastIndexOf('\n');
    const complete = i === nChunks - 1;
    const body = complete ? text : text.slice(0, lastNl + 1);
    const entries = body.split('\n').map(parseClusterLine).filter(Boolean);
    const r = blocksForPrefix(entries, target, { exact });
    blocks = r.blocks;
    if (r.complete || complete) break;
    if (blocks.length > maxBlocks) break;
  }
  const tooBroad = blocks.length > maxBlocks;
  // A too-broad prefix is only searched when a small limit can be met early (the index server stops at limit too).
  if (tooBroad && !(limit && limit <= 50)) throw tooBroadError(target, maxBlocks, collection);
  const toRead = blocks.slice(0, maxBlocks);
  const out = [];
  for (let b = 0; b < toRead.length; b += BLOCK_CONCURRENCY) {
    const batch = toRead.slice(b, b + BLOCK_CONCURRENCY);
    const texts = await Promise.all(batch.map(async (blk) => {
      const u = `${DATA_BASE}/cc-index/collections/${collection}/indexes/${blk.cdxFile}`;
      const { buf } = await fetchRange(u, blk.offset, blk.offset + blk.length - 1);
      try { return zlib.gunzipSync(buf).toString('utf8'); } catch (e) { throw Object.assign(new Error(`HTTP 502 data.commoncrawl.org unreadable block (${e.message})`), { status: 502 }); }
    }));
    for (const t of texts) out.push(...matchBlockLines(t, target, { exact, filterRe, statusRe }));
    if (limit && out.length >= limit) break;
  }
  if (tooBroad && out.length < limit) throw tooBroadError(target, maxBlocks, collection);
  return limit ? out.slice(0, limit) : out;
}
function tooBroadError(target, maxBlocks, collection) {
  return Object.assign(new Error(`cc_prefix_too_broad: ${target} spans more than ${maxBlocks} index blocks in ${collection}`), { status: 413, ccTooBroad: true });
}

/** Answer an index.commoncrawl.org query url from the files, as output=json text. */
async function answerIndexQuery(q, opts = {}) {
  const p = parseCcIndexQuery(q);
  if (!p) throw Object.assign(new Error(`not a Common Crawl index query: ${String(q).slice(0, 80)}`), { status: 400 });
  const recs = await lookup(p, opts);
  return recs.map((r) => JSON.stringify(r)).join('\n');
}

/** collinfo.json text built from data.commoncrawl.org/crawl-data/. */
async function collinfoFromDataSite({ fetchText } = {}) {
  const get = fetchText || (async (u) => { const r = await fetch(u, { signal: AbortSignal.timeout(60000) }); if (!r.ok) { const e = new Error(`HTTP ${r.status}`); e.status = r.status; throw e; } return r.text(); });
  const list = collectionsFromCrawlIds(await get(`${DATA_BASE}/crawl-data/index.html`));
  if (!list.length) throw Object.assign(new Error('no crawl ids on data.commoncrawl.org/crawl-data/'), { status: 502 });
  return JSON.stringify(list);
}

const isCollinfoUrl = (u) => /^https?:\/\/index\.commoncrawl\.org\/collinfo\.json/i.test(String(u || ''));

module.exports = {
  DATA_BASE, CHUNK, DEFAULT_CACHE_DIR, DEFAULT_IDX_DIR, ensureClusterIdx, IDX_MAX_BYTES, idxMinFreeBytes, listIdxCache, evictIdxCache, makeLocalChunkReader, toSurt, parseClusterLine, surtOf, blocksForPrefix, findStartChunk, firstFullLine,
  matchBlockLines, parseCcIndexQuery, isoWeekMonday, collectionsFromCrawlIds, lookup, answerIndexQuery, collinfoFromDataSite, isCollinfoUrl,
};
