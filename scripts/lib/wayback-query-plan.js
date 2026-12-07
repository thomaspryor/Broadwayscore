'use strict';
/**
 * BRO-8827: Wayback CDX query plan. Pure helpers (the fetching stays in gap-url-find.js).
 * Probed 2026-12-06: with IA auth a prefix query takes ~40s; nytimes.com 403s every prefix query (anon and auth);
 * anon requests after a burst get connection-refused. So: every query is bounded (from/to/limit), the method budget
 * covers 3 slow queries, each query gets a fair share (one slow query cannot starve the rest), and a host whose prefix
 * query 403s is remembered for the run and answered by exact-URL lookups of candidates other methods produced.
 */
const AC = require('./archive-cdx'); // the one place that knows IA auth/refusals (every CDX caller requires it)
const PREFIX_QUERY_MS = 60000;
const PREFIX_QUERIES_PER_REVIEW = 3;
const MAIN_PREFIX_QUERIES = 3;
const PACING_ALLOWANCE_MS = 60000;
/** Method budget: 3 prefix queries x 60s + pacing. */
const WAYBACK_BUDGET_MS = PREFIX_QUERIES_PER_REVIEW * PREFIX_QUERY_MS + PACING_ALLOWANCE_MS;
const EXACT_LOOKUPS_PER_REVIEW = 6;
const EXACT_QUERY_MS = 20000; // an exact url= lookup answers in 0.4-2s (live 2026-12-06)
const LANE_QUERIES_PER_REVIEW = 6; // prefix queries one review may queue for the slow lane

function isPrefixQuery(q) { return AC.isArchiveIndexUrl(q) && /[?&]matchType=prefix(?:&|$)/.test(String(q)); }
function queryTarget(q) { try { return new URL(q).searchParams.get('url') || ''; } catch { return ''; } }
/** Host of a CDX query's url= target ("www." dropped). */
function queryHost(q) { return queryTarget(q).replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0].toLowerCase(); }

/**
 * BRO-8866: a prefix too broad to ever answer inside the lane's limit. A host-wide scan (no path) or a one-level
 * section scan over more than ~6 months with only a regex filter on the whole archive of that section; probed live
 * these time out or burn the shared IA budget without finding a review. A dated or title-stem path
 * (variety.com/2001/legit/news/a-christmas-carol, theguardian.com/stage/ for a 2-month window) stays allowed.
 */
const OVER_BROAD_SPAN_DAYS = 190;
function isOverBroadPrefix(q) {
  if (!isPrefixQuery(q)) return false;
  let u; try { u = new URL(q); } catch { return false; }
  const target = (u.searchParams.get('url') || '').replace(/^https?:\/\//, '').replace(/^www\./, '');
  const segs = target.split('/').slice(1).filter(Boolean); // path segments after the host
  if (segs.some((s) => /^(?:19|20)\d\d$/.test(s))) return false; // a year segment narrows the scan
  if (!target.endsWith('/') && segs.length) return false; // a path stem (title start) is a narrow scan
  if (segs.length === 0) return true; // host-wide
  if (segs.length > 1) return false;
  const ts = (v) => { const m = /^(\d{4})(\d{2})?(\d{2})?/.exec(v || ''); return m ? Date.UTC(+m[1], m[2] ? +m[2] - 1 : 0, m[3] ? +m[3] : 1) : null; };
  const a = ts(u.searchParams.get('from')); const b = ts(u.searchParams.get('to'));
  return a == null || b == null || (b - a) / 86400000 > OVER_BROAD_SPAN_DAYS;
}

/** Ensure a prefix query carries from/to/limit (adds the review year window and limit=200 when missing). Pure. */
function boundPrefixQuery(q, { from, to, limit = 200 } = {}) {
  if (!isPrefixQuery(q)) return q;
  const u = new URL(q);
  if (!u.searchParams.get('from') && from) u.searchParams.set('from', String(from));
  if (!u.searchParams.get('to') && to) u.searchParams.set('to', String(to));
  if (!u.searchParams.get('limit')) u.searchParams.set('limit', String(limit));
  return u.toString();
}

/**
 * Exact-URL CDX lookups (fast: ~1-2s, live 2026-12-06) for candidate urls other methods produced
 * (AGG_LINK / SLUG_GUESS / SITEMAP), on the outlet's hosts. `hosts` = Set of hosts ("www." dropped);
 * subdomains of a listed host count.
 */
function exactLookupQueries(cands, hosts, { max = EXACT_LOOKUPS_PER_REVIEW } = {}) {
  const out = []; const seen = new Set();
  const onHost = (h) => !!hosts && [...hosts].some((x) => h === x || h.endsWith(`.${x}`));
  for (const c of cands || []) {
    let u; try { u = new URL(c.url); } catch { continue; }
    const host = u.hostname.replace(/^www\./, '').toLowerCase();
    if (!onHost(host)) continue;
    const key = host + u.pathname.replace(/\/$/, '');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ host, url: c.url, q: 'https://web.archive.org/cdx/search/cdx?' + new URLSearchParams({ url: c.url, fl: 'original,timestamp,statuscode', filter: 'statuscode:[23].*', limit: '1' }).toString() });
    if (out.length >= max) break;
  }
  return out;
}

/** Fair share of what is left of a method's budget for the next query; unused time rolls to the later queries. */
function queryShareMs(remainingMs, queriesLeft) {
  return Math.max(0, Math.floor(remainingMs / Math.max(1, queriesLeft)));
}

// ---------------------------------------------------------------------------
// BRO-8827 (redesign after the live 0/19, 2026-12-06 13:13Z): prefix queries
// answer in 9-60s+ with 503/504 regardless of auth, so they never run inside a
// review's method budget. A review reads prefix results from a disk cache; a
// miss is queued for the slow lane (scripts/wayback-prefix-lane.js: per host,
// one at a time, 120s timeout), which fills the cache for every review under
// that prefix. Pending prefix work keeps the method open ('pending_index'),
// never an error and never "nothing found".
// ---------------------------------------------------------------------------
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const LANE_QUERY_MS = 120000;
const CACHE_TTL_MS = 30 * 24 * 3600000; // a dated historic prefix's captures rarely change
const LANE_MAX_CONSECUTIVE_503 = 8; // BRO-8880: this many prefix-scan 503s in a row = the archive is down, stop the lane
const MAX_LANE_ATTEMPTS = 6; // after this many failed passes the query is parked (cached 'failed') for FAILED_COOLDOWN_MS, then re-queued
const FAILED_COOLDOWN_MS = 7 * 24 * 3600000;
// A 403 may be a passing block rather than policy: a refused host is re-tried after a week (ship-check 2026-12-06).
const REFUSED_HOST_TTL_MS = 7 * 24 * 3600000;
const LANE_LOCK_STALE_MS = 3 * 60000; // the drainer touches its lock every 30s
const laneDir = (env = process.env) => env.WAYBACK_PREFIX_DIR
  || (env.NODE_TEST_CONTEXT ? path.join(os.tmpdir(), `wayback-prefix-test-${process.pid}`) : path.join(os.homedir(), '.broadwayscore-state', 'wayback-prefix'));
const keyOf = (q) => crypto.createHash('sha1').update(String(q)).digest('hex').slice(0, 20);
const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };
function writeAtomic(p, obj) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj));
  fs.renameSync(tmp, p);
}

/** How long a cache entry of this status holds: ok 30d; refused / failed only their retry cooldown (7d). */
function cacheTtlFor(status, ttlMs = CACHE_TTL_MS) {
  if (status === 'refused') return Math.min(ttlMs, REFUSED_HOST_TTL_MS);
  if (status === 'failed') return Math.min(ttlMs, FAILED_COOLDOWN_MS);
  return ttlMs;
}
/**
 * Cached answer for a prefix query: {status:'ok', body} | {status:'refused'} | {status:'failed'} | null (miss or expired).
 * Expiry is status-aware, so the planner (re-queues after the cooldown) and the drainer (drops a queued query that is
 * already cached) agree: a refused/failed entry past its cooldown is a miss for both (ship-check 2026-12-06).
 */
function readPrefixCache(q, { dir = laneDir(), now = Date.now(), ttlMs = CACHE_TTL_MS } = {}) {
  const c = readJson(path.join(dir, 'cache', `${keyOf(q)}.json`));
  if (!c || c.q !== q || !(now - (c.ts || 0) < cacheTtlFor(c.status, ttlMs))) return null;
  return c;
}
function writePrefixCache(q, entry, { dir = laneDir(), now = Date.now() } = {}) {
  writeAtomic(path.join(dir, 'cache', `${keyOf(q)}.json`), { q, ts: now, ...entry });
}
/** Hosts whose prefix queries 403 (nytimes): exact lookups only, across runs. */
function refusedHosts({ dir = laneDir(), now = Date.now(), ttlMs = REFUSED_HOST_TTL_MS } = {}) {
  const m = readJson(path.join(dir, 'refused-hosts.json')) || {};
  return new Set(Object.keys(m).filter((h) => now - Date.parse(m[h]) < ttlMs));
}
function addRefusedHost(host, { dir = laneDir(), now = Date.now() } = {}) {
  const p = path.join(dir, 'refused-hosts.json');
  const cur = readJson(p) || {};
  cur[host] = new Date(now).toISOString(); writeAtomic(p, cur);
}
/** The reviews waiting on a queued query: [{showId, outletId}] (legacy files carry one as showId/outletId). */
function waitingOf(x) {
  const w = Array.isArray(x.waiting) ? x.waiting.slice() : [];
  if (x.showId && !w.some((r) => r.showId === x.showId && r.outletId === x.outletId)) w.unshift({ showId: x.showId, outletId: x.outletId });
  return w;
}
/**
 * Queue a prefix query for the slow lane: ONE file per query (keyed by the CDX URL), carrying the list of reviews
 * waiting on it (BRO-8866). Safe across processes (atomic rename; a race loses at most one waiting entry, never the query).
 * @returns {boolean} true when this created the file.
 */
function enqueuePrefix(q, meta = {}, { dir = laneDir(), now = Date.now() } = {}) {
  const p = path.join(dir, 'queue', `${keyOf(q)}.json`);
  const cur = readJson(p);
  const { showId, outletId, ...rest } = meta;
  if (cur && cur.q === q) {
    const w = waitingOf(cur);
    if (showId && !w.some((r) => r.showId === showId && r.outletId === outletId)) { writeAtomic(p, { ...cur, file: undefined, waiting: [...w, { showId, outletId }] }); }
    return false;
  }
  writeAtomic(p, { q, host: queryHost(q), queuedAt: now, attempts: 0, ...rest, ...(showId ? { showId, outletId, waiting: [{ showId, outletId }] } : {}) });
  return true;
}
/**
 * One-off, idempotent in-place migration of an existing queue (BRO-8866): every file gets its waiting list, files with an
 * over-broad prefix are removed (their reviews get 'not_applicable' for that query from planReview on the next pass,
 * with exact lookups as the fallback), and files for queries already answered in the cache are removed.
 * @returns {{files, kept, droppedOverBroad, droppedCached, mergedDuplicates, waitingReviews}}
 */
function migrateQueue({ dir = laneDir(), now = Date.now(), dryRun = false } = {}) {
  const st = { files: 0, kept: 0, droppedOverBroad: 0, droppedCached: 0, mergedDuplicates: 0, waitingReviews: 0 };
  const seen = new Map(); // q -> kept file path (a stray second file for one q folds into the first)
  for (const x of listQueue({ dir })) {
    st.files++;
    const rm = () => { if (!dryRun) { try { fs.unlinkSync(x.file); } catch { /* gone */ } } };
    if (isOverBroadPrefix(x.q)) { st.droppedOverBroad++; rm(); continue; }
    if (readPrefixCache(x.q, { dir, now })) { st.droppedCached++; rm(); continue; }
    const first = seen.get(x.q);
    if (first) {
      st.mergedDuplicates++;
      const keep = first.rec; const w = waitingOf(keep);
      for (const r of waitingOf(x)) if (!w.some((y) => y.showId === r.showId && y.outletId === r.outletId)) w.push(r);
      first.rec = { ...keep, waiting: w };
      if (!dryRun) writeAtomic(first.file, { ...first.rec, file: undefined });
      rm(); continue;
    }
    const w = waitingOf(x);
    const rec = { ...x, waiting: w };
    seen.set(x.q, { file: x.file, rec });
    if (!dryRun && (!Array.isArray(x.waiting) || x.waiting.length !== w.length)) writeAtomic(x.file, { ...rec, file: undefined });
    st.kept++;
  }
  for (const v of seen.values()) st.waitingReviews += v.rec.waiting.length;
  return st;
}
function listQueue({ dir = laneDir() } = {}) {
  const qd = path.join(dir, 'queue');
  let names = []; try { names = fs.readdirSync(qd).filter((n) => n.endsWith('.json')); } catch { return []; }
  return names.map((n) => ({ file: path.join(qd, n), ...(readJson(path.join(qd, n)) || {}) })).filter((x) => x.q);
}

/**
 * Plan one review's Wayback lookups (pure apart from the cache/queue reads it is handed).
 * @returns {{exact: Array<{host,url,q}>, cached: string[], pending: string[], parked: string[], refused: string[], notApplicable: string[]}}
 *   cached = bodies of answered prefix queries; pending = prefix queries not answered yet; refused = hosts that 403 prefix.
 */
function planReview({ prefixQueries, priorCandidates, hosts, refused, cacheRead }) {
  const out = { exact: exactLookupQueries(priorCandidates, hosts), cached: [], pending: [], parked: [], refused: [], notApplicable: [] };
  for (const q of prefixQueries || []) {
    const h = queryHost(q);
    if (isOverBroadPrefix(q)) { out.notApplicable.push(q); continue; } // BRO-8866: never queued; exact lookups cover it
    if (refused.has(h)) { if (!out.refused.includes(h)) out.refused.push(h); continue; }
    const c = cacheRead(q);
    if (c && c.status === 'refused' && Date.now() - (c.ts || 0) < REFUSED_HOST_TTL_MS) { if (!out.refused.includes(h)) out.refused.push(h); continue; }
    if (c && c.status === 'ok') out.cached.push(String(c.body || ''));
    else if (c && c.status === 'failed' && Date.now() - (c.ts || 0) < FAILED_COOLDOWN_MS) out.parked.push(q); // the lane gave up on it for now: open, not re-queued
    else out.pending.push(q);
  }
  return out;
}

/**
 * Slow lane: drain queued prefix queries. Per host one query at a time (hosts in parallel, `hostConcurrency`),
 * each with LANE_QUERY_MS. 2xx -> cached; 403 (not the auth refusal) -> host refused, cached; auth refusal -> stop;
 * anything else (503/504/timeout/refused connect) -> stays queued for a later pass (dropped after MAX_LANE_ATTEMPTS).
 * @returns {Promise<{ran, ok, refused, failed, dropped, left, stopped}>}
 */
async function drainPrefixQueue({ fetchText, dir = laneDir(), budgetMs = 30 * 60000, hostConcurrency = 3, queryMs = LANE_QUERY_MS, now = Date.now, log = () => {}, env = process.env } = {}) {
  const started = now();
  const stats = { ran: 0, ok: 0, refused: 0, failed: 0, dropped: 0, left: 0, unblocked: 0, stopped: null };
  // One drainer at a time (nightly + a hand run would fetch the same queries and resurrect finished entries).
  fs.mkdirSync(dir, { recursive: true });
  const release = require('./file-lock').tryAcquireFileLock(path.join(dir, 'lane.lock'), { staleMs: 0, abandonedMs: LANE_LOCK_STALE_MS });
  if (!release) { stats.stopped = 'lane_busy'; stats.left = listQueue({ dir }).length; return stats; }
  const beat = setInterval(() => { try { const t = new Date(); fs.utimesSync(path.join(dir, 'lane.lock'), t, t); } catch { /* */ } }, 30000);
  try { return await drainLocked({ fetchText, dir, budgetMs, hostConcurrency, queryMs, now, log, started, stats, env }); } finally { clearInterval(beat); release(); }
}
async function drainLocked({ fetchText, dir, budgetMs, hostConcurrency, queryMs, now, log, started, stats, env }) {
  const byHost = new Map();
  // BRO-8866: most reviews unblocked first (a query that keeps failing, 3+ attempts, goes behind the rest), then
  // least-tried, then least recently tried (an outage retry goes behind fresh work).
  const order = (x) => [(x.attempts || 0) >= 3 ? 1 : 0, -waitingOf(x).length, x.attempts || 0, x.lastTriedAt || x.queuedAt || 0];
  const cmp = (a, b) => { const oa = order(a); const ob = order(b); for (let i = 0; i < oa.length; i++) if (oa[i] !== ob[i]) return oa[i] - ob[i]; return 0; };
  for (const x of listQueue({ dir }).sort(cmp)) {
    if (isOverBroadPrefix(x.q)) { try { fs.unlinkSync(x.file); } catch { /* gone */ } stats.dropped++; continue; }
    if (!byHost.has(x.host)) byHost.set(x.host, []);
    byHost.get(x.host).push(x);
  }
  // Round-robin ONE query per host turn (never two in flight for a host): a host with a long, failing queue
  // cannot hold a worker for the whole budget and starve the rest (ship-check 2026-12-06).
  // One queued query: 'next' (carry on with this host), 'host_done' (host refused prefix queries), 'stop' (lane out of budget / no keys).
  const runOne = async (h, x) => {
    if (stats.stopped || now() - started > budgetMs - 5000) return 'stop';
    if (refusedHosts({ dir, now: now() }).has(h)) { try { fs.unlinkSync(x.file); } catch { /* gone */ } return 'next'; }
    if (readPrefixCache(x.q, { dir, now: now() })) { try { fs.unlinkSync(x.file); } catch { /* gone */ } return 'next'; }
    stats.ran++;
    const t0 = now();
    try {
      // maxWaitMs: the shared limiter's backoff wait counts against the lane budget too (its timeout starts at admission).
      const remaining = Math.max(5000, budgetMs - (now() - started));
      const body = await fetchText(x.q, { timeoutMs: Math.min(queryMs, remaining), maxWaitMs: remaining });
      writePrefixCache(x.q, { status: 'ok', body: String(body || '') }, { dir, now: now() });
      try { fs.unlinkSync(x.file); } catch { /* gone */ }
      stats.ok++; stats.consecutive503 = 0; stats.unblocked += waitingOf(x).length; log(`ok ${h} ${now() - t0}ms ${x.q}`);
    } catch (e) {
      // No IA keys: every query would be refused, stop. With keys sent, an auth-style 403 is this host's prefix
      // refusal (live 2026-12-06: the lane stopped on two hosts while others answered), never a lane-wide stop.
      if (e && e.kind === 'archive_auth_required' && !Object.keys(AC.iaAuthHeaders(env)).length) { stats.stopped = 'archive_auth_required'; log(`stop: archive_auth_required (no IA keys) at ${h}`); return 'stop'; }
      if (e && (e.status === 403 || e.kind === 'archive_auth_required')) {
        addRefusedHost(h, { dir, now: now() }); writePrefixCache(x.q, { status: 'refused' }, { dir, now: now() });
        try { fs.unlinkSync(x.file); } catch { /* gone */ }
        stats.refused++; log(`${e.kind === 'archive_auth_required' ? 'auth-403' : '403'} ${h}: exact lookups only for a week`); return 'host_done';
      }
      // The shared limiter refused admission without a request (its backoff outlasts the lane budget): every
      // further query would fail the same way, so stop instead of spinning through the queue (live 2026-12-06).
      if (e && e.rateLimited && e.waitTooLong) { stats.ran--; stats.stopped = 'backoff_exceeds_budget'; log(`stop: shared backoff outlasts the lane budget at ${h}`); return 'stop'; }
      stats.failed++;
      // An archive-wide slowdown (refused connect, 429, shared backoff) says nothing about this query: it is not counted
      // toward parking it. A 504 / timeout / prefix-scan 503 (BRO-8880: the query itself too heavy) is.
      const outage = !!(e && e.rateLimited);
      // BRO-8880: prefix-scan 503s no longer pause the host, so a real archive outage is caught here: stop after a run of them.
      // Any failure counts (review: a real outage mixes 503, 504 and timeouts); any answer resets the run.
      stats.consecutive503 = (stats.consecutive503 || 0) + 1;
      if (stats.consecutive503 >= LANE_MAX_CONSECUTIVE_503) { stats.stopped = 'archive_503_run'; log(`stop: ${stats.consecutive503} prefix scans in a row failed`); }
      const attempts = (x.attempts || 0) + (outage ? 0 : 1);
      if (attempts >= MAX_LANE_ATTEMPTS) { writePrefixCache(x.q, { status: 'failed', lastError: String((e && e.message) || e).slice(0, 160) }, { dir, now: now() }); try { fs.unlinkSync(x.file); } catch { /* gone */ } stats.dropped++; } else writeAtomic(x.file, { ...x, file: undefined, attempts, lastError: String((e && e.message) || e).slice(0, 160), lastTriedAt: now() });
      log(`fail${outage ? ' (outage)' : ''} ${h} ${now() - t0}ms ${String((e && e.message) || e).slice(0, 80)}`);
      // the shared limiter's backoff paces the next request (acquire waits it out): carry on with the next query
    }
    return 'next';
  };
  const hostsQ = [...byHost.keys()];
  const worker = async () => {
    for (let h; (h = hostsQ.shift()) != null;) {
      const x = byHost.get(h).shift();
      if (!x) continue;
      const r = await runOne(h, x);
      if (r === 'stop') return;
      if (r !== 'host_done' && byHost.get(h).length) hostsQ.push(h);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, hostConcurrency) }, worker));
  stats.left = listQueue({ dir }).length;
  return stats;
}

module.exports = {
  EXACT_QUERY_MS, LANE_QUERIES_PER_REVIEW, REFUSED_HOST_TTL_MS, FAILED_COOLDOWN_MS, LANE_LOCK_STALE_MS, LANE_QUERY_MS, CACHE_TTL_MS, MAX_LANE_ATTEMPTS, LANE_MAX_CONSECUTIVE_503, laneDir, readPrefixCache, writePrefixCache, refusedHosts, addRefusedHost, enqueuePrefix, migrateQueue, waitingOf, isOverBroadPrefix, OVER_BROAD_SPAN_DAYS, listQueue, planReview, drainPrefixQueue, MAIN_PREFIX_QUERIES, PREFIX_QUERIES_PER_REVIEW, PREFIX_QUERY_MS, WAYBACK_BUDGET_MS, EXACT_LOOKUPS_PER_REVIEW, isPrefixQuery, queryTarget, queryHost, boundPrefixQuery, exactLookupQueries, queryShareMs };
