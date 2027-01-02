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
const LANE_QUERIES_PER_REVIEW = 6; // unanswered prefix queries one review may have waiting on the slow lane at once (the rest follow as those are answered or parked)

function isPrefixQuery(q) { return AC.isArchiveIndexUrl(q) && /[?&]matchType=prefix(?:&|$)/.test(String(q)); }
function queryTarget(q) { try { return new URL(q).searchParams.get('url') || ''; } catch { return ''; } }
/** Host of a CDX query's url= target ("www." dropped). */
function queryHost(q) { return queryTarget(q).replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0].toLowerCase(); }

/**
 * BRO-8866: a prefix too broad to ever answer inside the lane's limit. CDX walks the whole prefix range of its
 * index for a prefix query; from/to/filter only thin the output, they do not narrow the walk. So a prefix must
 * itself narrow the walk: a title stem in the path (variety.com/2001/legit/news/a-christmas-carol) or a date
 * segment (newyorktheater.me/2016/). A host-wide or section-wide scan (theguardian.com/stage/, with the title
 * only in the regex filter) walks the outlet's whole section: refused, exact lookups cover it. Live queue
 * 2026-12-07: 2826 of 8640 queued scans were section-wide; the 96 answered ever found 2 usable hits that way.
 */
function isOverBroadPrefix(q) {
  if (!isPrefixQuery(q)) return false;
  const target = queryTarget(q).replace(/^https?:\/\//, '').replace(/^www\./, '');
  const segs = target.split('/').slice(1).filter(Boolean); // path segments after the host
  if (!segs.length) return true; // host-wide
  if (segs.some((s) => /^(?:19|20)\d\d$/.test(s))) return false; // a year segment narrows the walk
  return target.endsWith('/'); // a section path with no title stem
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
/**
 * BRO-8866: the queue is keyed per PREFIX, not per review query. Every review queues its own window and title
 * filter on the same prefix (theguardian.com/stage/ was queued 139 times), but the CDX cost is the walk of the
 * prefix, so one file per prefix holds the member queries and the lane runs ONE merged query (union window,
 * alternation filter), then answers each member from that body exactly as its own query would have.
 */
const TOKEN_FILTER = /^original:\.\*(.+)\.\*$/;
function groupKeyOf(q) {
  let u; try { u = new URL(q); } catch { return String(q); }
  const p = u.searchParams;
  const f = p.get('filter');
  // Only a plain title-token filter on an original,timestamp body can be merged and answered back per member.
  if (!/^original,timestamp/.test(p.get('fl') || '') || (f && !TOKEN_FILTER.test(f))) return String(q);
  return ['url', 'matchType', 'fl', 'collapse'].map((k) => p.get(k) || '').join('|');
}
const groupFileOf = (q, dir) => path.join(dir, 'queue', `${keyOf(groupKeyOf(q))}.json`);
const padTs = (v, fill) => (String(v || '').replace(/\D/g, '') + fill).slice(0, 14);
/** Member queries of a queue file: [{q, showId, outletId}] (legacy one-query files: one per waiting review). */
function membersOf(x) {
  if (Array.isArray(x.members)) return x.members.slice();
  const w = Array.isArray(x.waiting) ? x.waiting.slice() : [];
  if (x.showId && !w.some((r) => r.showId === x.showId && r.outletId === x.outletId)) w.unshift({ showId: x.showId, outletId: x.outletId });
  return w.length ? w.map((r) => ({ q: x.q, showId: r.showId, outletId: r.outletId })) : (x.q ? [{ q: x.q }] : []);
}
const memberQueries = (members) => [...new Set(members.map((m) => m.q))];
/** The reviews waiting on a queued file: [{showId, outletId}], distinct. */
function waitingOf(x) {
  const out = [];
  for (const m of membersOf(x)) if (m.showId && !out.some((r) => r.showId === m.showId && r.outletId === m.outletId)) out.push({ showId: m.showId, outletId: m.outletId });
  return out;
}
/** One CDX query answering every member query (union from/to, alternation filter, summed limit). Pure. */
function mergedQuery(qs) {
  if (qs.length <= 1) return qs[0];
  const us = qs.map((q) => new URL(q).searchParams);
  const u = new URL(qs[0]);
  const P = u.searchParams;
  const froms = us.map((p) => p.get('from')); const tos = us.map((p) => p.get('to'));
  if (froms.every(Boolean)) P.set('from', froms.reduce((m, v) => (padTs(v, '00000000000000') < padTs(m, '00000000000000') ? v : m))); else P.delete('from');
  if (tos.every(Boolean)) P.set('to', tos.reduce((m, v) => (padTs(v, '99999999999999') > padTs(m, '99999999999999') ? v : m))); else P.delete('to');
  const toks = us.map((p) => { const m = TOKEN_FILTER.exec(p.get('filter') || ''); return m ? m[1] : null; });
  if (toks.every(Boolean)) P.set('filter', `original:.*(${[...new Set(toks)].join('|')}).*`); else P.delete('filter');
  P.set('limit', String(Math.min(1000, us.reduce((n, p) => n + (Number(p.get('limit')) || 100), 0))));
  return u.toString().replace(/filter=original%3A/, 'filter=original:');
}
/** The part of a merged body one member query would have got: its window and its filter (CDX full-match). Pure. */
function memberBody(q, body) {
  const p = new URL(q).searchParams;
  const lo = p.get('from') ? padTs(p.get('from'), '00000000000000') : null;
  const hi = p.get('to') ? padTs(p.get('to'), '99999999999999') : null;
  const fm = TOKEN_FILTER.exec(p.get('filter') || '');
  const re = fm ? new RegExp(`^.*(?:${fm[1]}).*$`) : null;
  return String(body || '').split('\n').filter((line) => {
    const [orig, ts] = line.trim().split(/\s+/);
    if (!orig || !ts) return false;
    if (lo && padTs(ts, '00000000000000') < lo) return false;
    if (hi && padTs(ts, '00000000000000') > hi) return false;
    return !re || re.test(orig);
  }).join('\n');
}
// `q` is always a real member query (never the synthetic merged one), so an older lane reading `q` still caches
// a correct answer for that member (ship-check 2026-12-07).
function writeGroup(queuePath, rec) {
  const members = rec.members;
  const { queuePath: _omit, file: _legacy, ...body } = rec; // the in-memory path is not stored
  writeAtomic(queuePath, { ...body, showId: undefined, outletId: undefined, waiting: undefined, q: members[0].q, members });
}
/**
 * Member queries that one CDX call may answer exactly: identical in every parameter but the title filter. A wider
 * window would change what collapse=urlkey keeps (the first capture per URL in the WINDOW), so members with different
 * windows share the file but are asked separately (ship-check 2026-12-07). Pure.
 */
function mergeKeyOf(q) {
  let u; try { u = new URL(q); } catch { return String(q); }
  const P = new URLSearchParams(u.searchParams); P.delete('filter'); P.sort();
  return `${u.origin}${u.pathname}?${P}`;
}
/** The member queries the next call asks: the head's mergeable set (only the head when split). Pure. */
function headQueries(members, split) {
  const qs = memberQueries(members);
  if (split || qs.length === 1) return [qs[0]];
  const k = mergeKeyOf(qs[0]);
  return qs.filter((q) => mergeKeyOf(q) === k);
}
/**
 * Write back after a call: re-read the file (a driver may have added members while the call ran), drop the answered
 * queries, unlink when none is left. A race between this read and the rename can still lose one member; its review
 * re-queues it on its next pass. @returns remaining members
 */
function commitGroup(x, answered, patch = {}) {
  const cur = readJson(x.queuePath);
  const base = cur && cur.q ? membersOf(cur) : x.members;
  const left = base.filter((m) => !answered.has(m.q));
  if (!left.length) { try { fs.unlinkSync(x.queuePath); } catch { /* gone */ } return left; }
  const tries = { ...((cur && cur.tries) || x.tries || {}), ...(patch.tries || {}) };
  const heavy504 = { ...((cur && cur.heavy504) || x.heavy504 || {}), ...(patch.heavy504 || {}) }; // BRO-8741: trailing 504 run per query
  for (const q of answered) { delete tries[q]; delete heavy504[q]; }
  writeGroup(x.queuePath, { ...(cur && cur.q ? cur : x), ...patch, tries, heavy504, attempts: Math.max(0, ...left.map((m) => tries[m.q] || 0)), members: left });
  return left;
}
/**
 * Queue a prefix query for the slow lane: ONE file per prefix (BRO-8866), the query and its review added as a member.
 * Safe across processes (atomic rename; a race loses at most one member, which the next pass of that review re-adds).
 * @returns {boolean} true when this created the file.
 */
function enqueuePrefix(q, meta = {}, { dir = laneDir(), now = Date.now() } = {}) {
  const p = groupFileOf(q, dir);
  const cur = readJson(p);
  const { showId, outletId, ...rest } = meta;
  const m = { q, ...(showId ? { showId, outletId } : {}) };
  if (cur && cur.q) {
    const ms = membersOf(cur);
    if (ms.some((x) => x.q === q && (x.showId || null) === (showId || null) && (x.outletId || null) === (outletId || null))) return false;
    writeGroup(p, { ...cur, members: [...ms, m] });
    return false;
  }
  writeGroup(p, { host: queryHost(q), queuedAt: now, attempts: 0, ...rest, group: groupKeyOf(q), members: [m] });
  return true;
}
/**
 * Idempotent in-place migration (BRO-8866): every file is folded into its prefix's file (no member is lost),
 * over-broad member queries are removed (planReview answers them 'not_applicable', exact lookups as the fallback),
 * and member queries already answered in the cache are removed.
 * @returns {{files, groups, kept, droppedOverBroad, droppedCached, mergedFiles, memberQueries, waitingReviews}}
 */
function migrateQueue({ dir = laneDir(), now = Date.now(), dryRun = false } = {}) {
  const st = { files: 0, groups: 0, kept: 0, droppedOverBroad: 0, droppedCached: 0, mergedFiles: 0, memberQueries: 0, waitingReviews: 0 };
  const groups = new Map(); // group file -> {rec, sources:Set<file>}
  for (const x of listQueue({ dir })) {
    st.files++;
    const live = [];
    for (const m of membersOf(x)) {
      if (isOverBroadPrefix(m.q)) { st.droppedOverBroad++; continue; }
      if (readPrefixCache(m.q, { dir, now })) { st.droppedCached++; continue; }
      live.push(m);
    }
    const target = groupFileOf(x.q, dir);
    let g = groups.get(target);
    if (!g) { g = { rec: null, sources: new Set(), seen: new Map() }; groups.set(target, g); } else st.mergedFiles++;
    g.sources.add(x.queuePath);
    if (x.mtimeMs !== null && x.mtimeMs !== undefined) g.seen.set(x.queuePath, x.mtimeMs);
    if (!live.length) continue;
    if (!g.rec) g.rec = { host: x.host || queryHost(x.q), queuedAt: x.queuedAt || now, attempts: 0, ...(x.lastTriedAt ? { lastTriedAt: x.lastTriedAt } : {}), ...(x.lastError ? { lastError: x.lastError } : {}), ...(x.split ? { split: true } : {}), group: groupKeyOf(x.q), tries: {}, members: [] };
    else { g.rec.queuedAt = Math.min(g.rec.queuedAt, x.queuedAt || now); if (x.split) g.rec.split = true; if (x.lastTriedAt) g.rec.lastTriedAt = Math.max(g.rec.lastTriedAt || 0, x.lastTriedAt); }
    // Per-query failure counts survive the fold (max per query; a legacy file's attempts count for its one query), or a
    // query that keeps failing would never reach MAX_LANE_ATTEMPTS and be parked (BRO-8949 review).
    for (const m of live) { const n = ((x.tries || {})[m.q]) || (Array.isArray(x.members) && x.tries ? 0 : x.attempts) || 0; if (n) g.rec.tries[m.q] = Math.max(g.rec.tries[m.q] || 0, n); }
    for (const m of live) { const h = (x.heavy504 || {})[m.q] || 0; if (h) { g.rec.heavy504 = g.rec.heavy504 || {}; g.rec.heavy504[m.q] = Math.max(g.rec.heavy504[m.q] || 0, h); } } // BRO-8741
    g.rec.attempts = Math.max(0, ...Object.values(g.rec.tries));
    for (const m of live) if (!g.rec.members.some((y) => y.q === m.q && y.showId === m.showId && y.outletId === m.outletId)) g.rec.members.push(m);
  }
  for (const [target, g] of groups) {
    if (g.rec) { st.groups++; st.memberQueries += memberQueries(g.rec.members).length; st.waitingReviews += waitingOf(g.rec).length; }
    if (dryRun) continue;
    // A source written since the snapshot (an older-code sweep enqueuing) would be overwritten or unlinked with its new
    // member lost: leave this group for the next drain.
    let changed = false;
    for (const [f, m] of g.seen) { try { if (fs.statSync(f).mtimeMs !== m) changed = true; } catch { /* gone: nothing to lose */ } }
    if (!g.seen.has(target) && fs.existsSync(target)) changed = true;
    if (changed) { st.skippedChanged = (st.skippedChanged || 0) + 1; continue; }
    if (g.rec) writeGroup(target, g.rec);
    for (const f of g.sources) if (f !== target || !g.rec) { try { fs.unlinkSync(f); } catch { /* gone */ } }
  }
  st.kept = st.groups;
  return st;
}
/**
 * BRO-8949: how many CDX calls the lane still has to make for these queue files (listQueue output), the unit its
 * "cached N" rate is in. Files are folded by prefix group as the drain folds them; over-broad and already-answered
 * member queries (any live cache entry: ok, refused or parked failed) and refused hosts are never asked, as in the
 * drain; a split group asks each query alone, otherwise one call per merge key. A merged call that later truncates
 * splits into more calls, so this is a floor. Counting files instead overstated the queue ~16% (6449 files = 5554
 * calls, live 2026-12-08). Pure apart from cacheRead.
 */
function pendingCalls(items, { cacheRead = () => null, refused = new Set() } = {}) {
  const groups = new Map();
  for (const x of items || []) {
    const k = x.group || groupKeyOf(x.q);
    const g = groups.get(k) || { split: false, qs: new Set() };
    if (x.split) g.split = true;
    for (const m of membersOf(x)) {
      if (isOverBroadPrefix(m.q) || refused.has(queryHost(m.q))) continue;
      if (cacheRead(m.q)) continue; // the drain drops every live cache entry, whatever its status
      g.qs.add(m.q);
    }
    groups.set(k, g);
  }
  let calls = 0;
  for (const g of groups.values()) calls += g.split ? g.qs.size : new Set([...g.qs].map(mergeKeyOf)).size;
  return calls;
}
function listQueue({ dir = laneDir() } = {}) {
  const qd = path.join(dir, 'queue');
  let names = []; try { names = fs.readdirSync(qd).filter((n) => n.endsWith('.json')); } catch { return []; }
  // mtimeMs is taken BEFORE the read (non-enumerable, so it is never written back): migrateQueue skips a group whose
  // file changed after this, so a member another process added between the read and the fold is never lost.
  return names.map((n) => {
    const p = path.join(qd, n);
    let m = null; try { m = fs.statSync(p).mtimeMs; } catch { /* gone */ }
    const x = { ...(readJson(p) || {}), queuePath: p };
    Object.defineProperty(x, 'mtimeMs', { value: m, enumerable: false });
    return x;
  }).filter((x) => x.q);
}

/**
 * Plan one review's Wayback lookups (pure apart from the cache/queue reads it is handed).
 * @returns {{exact: Array<{host,url,q}>, cached: string[], pending: string[], overCap: string[], parked: string[], refused: string[], notApplicable: string[], scanInfeasible: string[]}}
 *   cached = bodies of answered prefix queries; pending = prefix queries not answered yet (at most
 *   maxPending); overCap = the unanswered rest, asked on a later pass once these are answered (BRO-8827: capping the LIST
 *   instead asked the same first 6 forever, and 265 reviews stayed open with nothing queued); refused = hosts that 403 prefix;
 *   scanInfeasible = parked scans that 504'd on their last HEAVY_SCAN_TRIES tries while a sibling query of this review
 *   answered (BRO-8741, wayback-scan-infeasible.js): typed as searched-but-infeasible, never parked-open.
 */
const SIBLING_WINDOW_MS = 24 * 3600000; // BRO-8741: a sibling answer counts only if it is this fresh relative to the failure
function planReview({ prefixQueries, priorCandidates, hosts, refused, cacheRead, maxPending = LANE_QUERIES_PER_REVIEW }) {
  const out = { exact: exactLookupQueries(priorCandidates, hosts), cached: [], pending: [], overCap: [], parked: [], refused: [], notApplicable: [], scanInfeasible: [] };
  const heavyParked = new Map(); // parked query -> its trailing 504 run
  const heavyTs = new Map(); // parked query -> when the lane gave up on it
  const okTs = []; // timestamps of the answered sibling queries
  for (const q of prefixQueries || []) {
    const h = queryHost(q);
    if (isOverBroadPrefix(q)) { out.notApplicable.push(q); continue; } // BRO-8866: never queued; exact lookups cover it
    if (refused.has(h)) { if (!out.refused.includes(h)) out.refused.push(h); continue; }
    const c = cacheRead(q);
    if (c && c.status === 'refused' && Date.now() - (c.ts || 0) < REFUSED_HOST_TTL_MS) { if (!out.refused.includes(h)) out.refused.push(h); continue; }
    if (c && c.status === 'ok') { out.cached.push(String(c.body || '')); okTs.push(c.ts || 0); }
    else if (c && c.status === 'failed' && Date.now() - (c.ts || 0) < FAILED_COOLDOWN_MS) { out.parked.push(q); heavyParked.set(q, c.heavy504 || 0); heavyTs.set(q, c.ts || 0); } // the lane gave up on it for now: open, not re-queued
    else if (out.pending.length < maxPending) out.pending.push(q);
    else out.overCap.push(q);
  }
  // BRO-8741: siblings answered = another prefix query of THIS review has a cached answer (the archive answered us).
  const SI = require('./wayback-scan-infeasible');
  // The sibling must have answered around the time the scan failed (within SIBLING_WINDOW_MS), else a 30-day-old
  // cache hit would make a real outage look like an infeasible scan.
  for (const [q, heavy504] of heavyParked) {
    const siblingsAnswered = okTs.some((t) => Math.abs(t - (heavyTs.get(q) || 0)) <= SIBLING_WINDOW_MS);
    if (SI.classifyPrefixScan({ heavy504, siblingsAnswered }) !== SI.SCAN_INFEASIBLE) continue;
    out.parked.splice(out.parked.indexOf(q), 1);
    out.scanInfeasible.push(q);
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
  // BRO-8949: fold the queue into one file per prefix before draining (idempotent, under the lane lock). A process
  // running older code keeps writing one-file-per-review queries and over-broad scans (8899 files for ~5400 prefixes
  // on 2026-12-08), which the forecast counted as work that could never finish. Never lets a fold error stop the lane.
  try { const m = migrateQueue({ dir, now: now() }); if (m.mergedFiles || m.droppedOverBroad || m.droppedCached) log(`queue compacted: ${JSON.stringify(m)}`); } catch (e) { log(`queue compaction failed (draining as is): ${String((e && e.message) || e).slice(0, 120)}`); }
  const byHost = new Map();
  // BRO-8866: most reviews unblocked first (a query that keeps failing, 3+ attempts, goes behind the rest), then
  // least-tried, then least recently tried (an outage retry goes behind fresh work).
  const order = (x) => [(x.attempts || 0) >= 3 ? 1 : 0, -waitingOf(x).length, x.attempts || 0, x.lastTriedAt || x.queuedAt || 0];
  const cmp = (a, b) => { const oa = order(a); const ob = order(b); for (let i = 0; i < oa.length; i++) if (oa[i] !== ob[i]) return oa[i] - ob[i]; return 0; };
  for (const x of listQueue({ dir }).sort(cmp)) {
    const ms = membersOf(x);
    const keep = ms.filter((m) => !isOverBroadPrefix(m.q));
    if (keep.length < ms.length) { stats.dropped += memberQueries(ms).length - memberQueries(keep).length; if (keep.length) writeGroup(x.queuePath, { ...x, members: keep }); else { try { fs.unlinkSync(x.queuePath); } catch { /* gone */ } continue; } }
    if (!byHost.has(x.host)) byHost.set(x.host, []);
    byHost.get(x.host).push(x);
  }
  // Round-robin ONE query per host turn (never two in flight for a host): a host with a long, failing queue
  // cannot hold a worker for the whole budget and starve the rest (ship-check 2026-12-06).
  // One queued query: 'next' (carry on with this host), 'host_done' (host refused prefix queries), 'stop' (lane out of budget / no keys).
  const runOne = async (h, x) => {
    if (stats.stopped || now() - started > budgetMs - 5000) return 'stop';
    if (refusedHosts({ dir, now: now() }).has(h)) { try { fs.unlinkSync(x.queuePath); } catch { /* gone */ } return 'next'; }
    // Members another pass already answered drop out; the file goes when none is left.
    const fresh = (readJson(x.queuePath) || x);
    const members = membersOf(fresh).filter((m) => !readPrefixCache(m.q, { dir, now: now() }));
    if (!members.length) { try { fs.unlinkSync(x.queuePath); } catch { /* gone */ } return 'next'; }
    x = { ...fresh, queuePath: x.queuePath, members };
    const qs = memberQueries(members);
    const asked = headQueries(members, x.split);
    x.q = mergedQuery(asked);
    const err = (e) => String((e && e.message) || e).slice(0, 160);
    stats.ran++;
    const t0 = now();
    try {
      // maxWaitMs: the shared limiter's backoff wait counts against the lane budget too (its timeout starts at admission).
      const remaining = Math.max(5000, budgetMs - (now() - started));
      const body = await fetchText(x.q, { timeoutMs: Math.min(queryMs, remaining), maxWaitMs: remaining });
      const text = String(body || '');
      // A merged answer that hit its limit may have cut off ANY member's rows: none is answered from it, and the
      // members are asked one by one from then on. One query asked: the body as is.
      const limit = Number(new URL(x.q).searchParams.get('limit')) || Infinity;
      const truncated = asked.length > 1 && text.split('\n').filter((l) => l.trim()).length >= limit;
      const answered = new Set();
      if (!truncated) for (const mq of asked) { writePrefixCache(mq, { status: 'ok', body: asked.length === 1 ? text : memberBody(mq, text) }, { dir, now: now() }); answered.add(mq); }
      stats.unblocked += waitingOf({ members: members.filter((m) => answered.has(m.q)) }).length;
      const left = commitGroup(x, answered, truncated ? { split: true } : {});
      if (left.length) byHost.get(h).push({ ...x, members: left, split: x.split || truncated });
      stats.ok++; stats.answeredQueries = (stats.answeredQueries || 0) + answered.size; stats.consecutive503 = 0;
      log(`ok ${h} ${now() - t0}ms ${answered.size}/${asked.length} asked (${qs.length} queued) ${truncated ? '(truncated: asking one by one) ' : ''}${x.q}`);
    } catch (e) {
      // No IA keys: every query would be refused, stop. With keys sent, an auth-style 403 is this host's prefix
      // refusal (live 2026-12-06: the lane stopped on two hosts while others answered), never a lane-wide stop.
      if (e && e.kind === 'archive_auth_required' && !Object.keys(AC.iaAuthHeaders(env)).length) { stats.stopped = 'archive_auth_required'; log(`stop: archive_auth_required (no IA keys) at ${h}`); return 'stop'; }
      if (e && (e.status === 403 || e.kind === 'archive_auth_required')) {
        addRefusedHost(h, { dir, now: now() });
        for (const mq of qs) writePrefixCache(mq, { status: 'refused' }, { dir, now: now() }); // the whole host refuses prefix scans
        try { fs.unlinkSync(x.queuePath); } catch { /* gone */ }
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
      // A merged call that failed says nothing about each member alone: ask them one by one, count no attempt.
      // Attempts are per query; only a query that failed alone MAX_LANE_ATTEMPTS times is parked (ship-check 2026-12-07).
      if (asked.length > 1) commitGroup(x, new Set(), { split: true, lastError: err(e), lastTriedAt: now() });
      else {
        const q1 = asked[0];
        const n = ((x.tries || {})[q1] || (Array.isArray(x.members) && x.tries ? 0 : x.attempts) || 0) + (outage ? 0 : 1);
        // BRO-8741: the query's run of consecutive 504 tries (an outage keeps the run, any other failure resets it).
        const prevHeavy = (x.heavy504 || {})[q1] || 0;
        const heavy = outage ? prevHeavy : require('./wayback-scan-infeasible').nextHeavyRun(prevHeavy, e);
        if (n >= MAX_LANE_ATTEMPTS) { writePrefixCache(q1, { status: 'failed', lastError: err(e), heavy504: heavy }, { dir, now: now() }); commitGroup(x, new Set([q1]), { lastError: err(e), lastTriedAt: now() }); stats.dropped++; }
        else commitGroup(x, new Set(), { tries: { [q1]: n }, heavy504: { [q1]: heavy }, lastError: err(e), lastTriedAt: now() });
      }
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

/**
 * BRO-8949 (owner 2026-12-11: no waiting on small quotas): a lane fetchText that asks each prefix scan through the paid
 * proxy (fetchViaProxy = scraper.js fetchWithScrapingBee: 1 credit, no JS; its credit guards, breaker and spend ledger
 * apply) instead of this Mac's shared Wayback slot (~6 scans/h under the sweep). An empty body is a real "no captures"
 * answer. A skip (budget, breaker, credits) stops the lane like a shared backoff; an HTML page or a proxy error is a
 * plain failure carrying no .status, so a proxy-side 403 can never mark the host as refusing prefix scans.
 */
function proxyLaneFetchText(fetchViaProxy) {
  return async (url) => {
    // A proxy-side failure says nothing about the query: an outage (rateLimited, never waitTooLong), so it does not count
    // toward parking the query and the lane's consecutive-failure stop still ends a run of them (review 2026-12-11).
    const outage = (msg) => { const e = new Error(msg); e.rateLimited = true; return e; };
    let skipped = null;
    let got;
    try {
      got = await fetchViaProxy(url, { renderJs: false, fallbackFrom: 'wayback-prefix-lane', onSkip: (w) => { skipped = w; } });
    } catch (e) { throw outage(`proxy error: ${String((e && e.message) || e).slice(0, 120)}`); }
    if (skipped) { const e = new Error(`proxy skipped (${skipped})`); e.rateLimited = true; e.waitTooLong = true; throw e; }
    // fetchWithScrapingBee logs a failed request (timeout, HTTP error) and resolves null.
    if (!got) throw outage('proxy request failed');
    const body = typeof got.content === 'string' ? got.content : '';
    if (got.status != null && got.status !== 200) throw outage(`proxy answered HTTP ${got.status}`);
    if (AC.classifyArchiveResponse(200, body)) throw AC.authRequiredError(url);
    // Only CDX rows ("<url> <timestamp> ...") or an empty body are an answer; anything else (an error page) is not cached.
    const first = body.split('\n').find((l) => l.trim());
    if (first != null && !/^\S+\s+\d{4,14}(\s|$)/.test(first.trim())) throw outage(`proxy body is not CDX rows: ${first.trim().slice(0, 60)}`);
    return body;
  };
}

module.exports = {
  proxyLaneFetchText,
  EXACT_QUERY_MS, LANE_QUERIES_PER_REVIEW, REFUSED_HOST_TTL_MS, FAILED_COOLDOWN_MS, LANE_LOCK_STALE_MS, LANE_QUERY_MS, CACHE_TTL_MS, MAX_LANE_ATTEMPTS, LANE_MAX_CONSECUTIVE_503, laneDir, readPrefixCache, writePrefixCache, refusedHosts, addRefusedHost, enqueuePrefix, migrateQueue, waitingOf, membersOf, memberQueries, mergedQuery, memberBody, groupKeyOf, mergeKeyOf, headQueries, isOverBroadPrefix, listQueue, pendingCalls, planReview, drainPrefixQueue, MAIN_PREFIX_QUERIES, PREFIX_QUERIES_PER_REVIEW, PREFIX_QUERY_MS, WAYBACK_BUDGET_MS, EXACT_LOOKUPS_PER_REVIEW, isPrefixQuery, queryTarget, queryHost, boundPrefixQuery, exactLookupQueries, queryShareMs };
