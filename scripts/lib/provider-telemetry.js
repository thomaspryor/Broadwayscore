/**
 * provider-telemetry.js — per-call attribution for every scraping provider
 * (Bright Data, ScrapingBee, Scrapingdog, Browserbase), generalized from
 * bd-telemetry.js for task #752.
 *
 * bd-telemetry.js already emitted `[BD Call]`/`[SB Call]` stdout lines with
 * per-script attribution — good design, but stdout-only means Actions-log
 * retention (90d) and zero visibility for local/launchd runs. This module adds
 * a durable, committed ledger (data/audit/scraper-spend-ledger.jsonl) IN
 * ADDITION to the stdout line, so CI, launchd, and local runs all land in one
 * place the daily reconciliation (check-provider-spend.js) can read.
 *
 * bd-telemetry.js's recordBdCall/recordSbCall/recordSdCall now delegate here
 * (unchanged call signature — scraper.js and url-discovery.js need no edits).
 * recordBbCall is new, called only from the browserbase-session.js chokepoint.
 *
 * attributedPct (pure, tested) answers "did we capture ALL of it?": it compares
 * a day's ledger call/session counts against that day's billing-API totals
 * (already computed by provider-spend-core.js's computeDayRecord). A gap here
 * means code we aren't instrumenting spent money — that becomes the alert.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { isTestRun } = require('./test-run-guard');
const { AsyncLocalStorage } = require('async_hooks');
const { randomUUID } = require('crypto');

// SERP breakers live in one Node process, not an entire workflow or job.
// Union merges can reorder ledger lines; use run_seq within run_id instead.
const SERP_RUN_ID = randomUUID();
let _serpRunSequence = 0;

// Per-show spend attribution (BRO-3386). A per-show loop wraps its work in
// withSpendShow(show.id, fn) and every provider call made under it (fetchPage,
// SERP, site search) stamps showId on its ledger row without threading the id
// through each call site. AsyncLocalStorage keeps concurrent shows apart, which
// a process-wide env var can't (fetch-show-images-auto.js runs shows in
// parallel). Single-show processes (opening-night-poller.js --show=ID) set
// SCRAPER_SPEND_SHOW_ID instead.
const _spendShow = new AsyncLocalStorage();

/** Run fn with showId attached to every ledger row it records. Returns fn's result. */
function withSpendShow(showId, fn) {
  const cur = _spendShow.getStore() || {};
  return _spendShow.run({ ...cur, showId: showId || null }, fn);
}

/** Keep outlet attribution through SERP retries and provider fallbacks (BRO-6537). */
function withSpendOutlet(outletId, fn) {
  const cur = _spendShow.getStore() || {};
  return _spendShow.run({ ...cur, outletId: outletId || null }, fn);
}

/**
 * Run fn with fallback_from set on every row it records (BRO-3344): a SERP
 * call made because a cheaper provider already failed is tagged with that
 * provider, so the ledger can tell a designed fallback from a first choice.
 * Keeps the surrounding showId.
 */
function withSpendFallback(fallbackFrom, fn) {
  const cur = _spendShow.getStore() || {};
  return _spendShow.run({ ...cur, fallbackFrom: fallbackFrom || null }, fn);
}

/** fallback_from a row recorded now would carry (opts > context > null). */
function currentSpendFallback(explicit) {
  if (explicit) return explicit;
  const store = _spendShow.getStore();
  return (store && store.fallbackFrom) || null;
}

// BRO-8325: 45% of SB rows carried no showId because single-show CLI runs
// (ingest-review-from-url.js --show=X, opening-night-lane.js --show=X, every
// `--show=X` child a per-show loop spawns) never wrapped themselves. A process
// whose argv names exactly one show is spending for that show. Slug-shaped ids
// only (lowercase, at least one hyphen), so `--show=a,b`, `--show=all` and
// placeholders never attribute.
const SHOW_ID_ARG_RE = /^--shows?=([a-z0-9]+(?:-[a-z0-9]+)+)$/;

/** Pure: the single show id named by `--show=ID` / `--shows=ID` in argv, else null. */
function showIdFromArgv(argv = process.argv) {
  let found = null;
  for (const a of argv || []) {
    if (typeof a !== 'string' || !/^--shows?=/.test(a)) continue;
    const m = SHOW_ID_ARG_RE.exec(a);
    if (!m || (found && found !== m[1])) return null; // a list or two different shows: not one show
    found = m[1];
  }
  return found;
}

// Opt-in only (review of BRO-8325): the SB market gate keys on the ledger showId,
// so a process that takes `--show=X` as a filter but also fetches shared pages
// (scrape-theatre-reviews --shows=X, audit-outlet-ground-truth --show=X) must not
// be stamped X implicitly. A single-show script that spends only for its show
// calls adoptArgvShow() once at startup.
let _argvShowId = null;
function adoptArgvShow(argv = process.argv) {
  _argvShowId = showIdFromArgv(argv);
  return _argvShowId;
}

/** Pure-ish: the showId a row recorded now would carry (opts > context > env > adopted argv > null). */
function currentSpendShowId(explicit) {
  if (explicit) return explicit;
  const store = _spendShow.getStore();
  if (store && store.showId) return store.showId;
  return process.env.SCRAPER_SPEND_SHOW_ID || _argvShowId || null;
}

const REPO_ROOT = path.join(__dirname, '..', '..');
const LEDGER_PATH = path.join(REPO_ROOT, 'data', 'audit', 'scraper-spend-ledger.jsonl');
// ~2-3 days at 2026-09 volume (15-20K rows/day).
const MAX_LEDGER_LINES = 45000;
// BRO-4936: a line cap alone is not a time guarantee. 2026-10-09 logged ~48K
// rows, so before the next day's check-provider-spend.js reconciliation ran
// the 45K cap had already eaten that day's first ~15h and Bright Data read 58%
// attributed (79/75/58% on 10-07..10-09) though every call had been logged.
// The check counts yesterday's UTC day, and SB/SD credits since the previous
// reconciliation's capturedAt, which after one skipped run is two days back.
// So rows since 00:00Z the day before yesterday are never trimmed below this
// hard ceiling. BRO-6990: rows are ~385 bytes each (2026-11-04: 44MB / 114K
// rows), so a full 3-day window at the 48K/day peak is ~144K rows = ~55MB:
// over GitHub's 50MB warning (a warning only) but far under its 100MB
// rejection. Do not cut the ceiling below 3 x peak-day rows to chase the
// warning: that drops rows check-provider-spend.js still counts (BRO-4936).
const HARD_MAX_LEDGER_LINES = 150000;
const TAG_BY_PROVIDER = {
  brightdata: 'BD',
  scrapingbee: 'SB',
  scrapingdog: 'SD',
  browserbase: 'BB',
};

function _scriptName() {
  try {
    const argv1 = process.argv[1];
    if (!argv1) return 'unknown';
    return path.basename(argv1);
  } catch { return 'unknown'; }
}

function _hostOf(url) {
  if (!url) return null;
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch { return null; }
}

// Overridable at call time (not module load) so tests can redirect ledger
// writes to a scratch path instead of polluting the real committed ledger —
// every recordProviderCall() in a test run was writing real rows here until
// this was added (caught while shipping task #752).
let _testLedgerCleanup = false;
function _ledgerPath() {
  if (process.env.SCRAPER_SPEND_LEDGER_PATH) return process.env.SCRAPER_SPEND_LEDGER_PATH;
  // BRO-4220: under `node --test` (Node sets NODE_TEST_CONTEXT in every test
  // process, and child processes inherit it) never default to the real
  // committed ledger. ~40 test files reach a record*Call path without setting
  // SCRAPER_SPEND_LEDGER_PATH; a local run appended fake rows and, via
  // rotation, dropped real ones (1,289 in one BRO-4215 run). Real script runs
  // never have NODE_TEST_CONTEXT, so production writes are unchanged.
  if (isTestRun()) {
    const p = path.join(require('os').tmpdir(), `scraper-spend-ledger.test-${process.pid}.jsonl`);
    if (!_testLedgerCleanup) {
      _testLedgerCleanup = true;
      process.once('exit', () => { try { fs.unlinkSync(p); } catch (_) { /* never written */ } });
    }
    return p;
  }
  return LEDGER_PATH;
}

/**
 * Pure: keep the newest `max` ledger lines BY TIMESTAMP. The file is
 * merge=union in .gitattributes, so after concurrent CI pushes it is not in
 * time order (2026-09-29: line 0 was from that day, 09-19 rows sat ~24K lines
 * down). Slicing off the first lines therefore deleted recent rows and cut
 * provider attribution. Every row is written as JSON.stringify({ ts, ... }),
 * so the leading `{"ts":"<ISO>"` prefix sorts chronologically without a parse;
 * a line without that prefix sorts first and is dropped before any real row.
 */
function trimLedgerLines(lines, max = MAX_LEDGER_LINES, now = new Date(), hardMax = HARD_MAX_LEDGER_LINES) {
  if (lines.length <= max) return lines;
  const key = (l) => (l.startsWith('{"ts":"') ? l.slice(7, 31) : '');
  // Exact-line dedupe (full record is the identity, as in
  // merge-scraper-spend-ledger.js): the re-sort moves blocks, and a concurrent
  // merge=union can then keep both copies of a moved block.
  const sorted = [...new Set(lines)]
    .map((l, i) => [key(l), i, l])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] - b[1]));
  // Keep every row since 00:00Z the day before yesterday (what
  // check-provider-spend.js may still have to count), at least `max` rows, at
  // most `hardMax`.
  const keepFrom = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 2)).toISOString();
  let firstRecent = sorted.length;
  while (firstRecent > 0 && sorted[firstRecent - 1][0] >= keepFrom) firstRecent--;
  const keep = Math.min(Math.max(max, sorted.length - firstRecent), hardMax);
  return sorted.slice(Math.max(0, sorted.length - keep)).map((e) => e[2]);
}

// BRO-6988: the full trim reads, dedupes, sorts and rewrites the whole ledger
// (~44MB / ~114K rows by 2026-11). Doing that on EVERY append froze the event
// loop 0.5-5.6s per fetch batch in the long-lived opening-night lane (CPU
// profile: trimLedgerLines + readFileSync + writeFileSync were every top
// stall). So a process trims on its first append to a path (short scripts
// behave as before, and the rewrite guarantees a trailing newline), then
// appends one line at a time and re-trims every TRIM_EVERY_APPENDS appends,
// which bounds the file at hardMax + TRIM_EVERY_APPENDS rows.
const TRIM_EVERY_APPENDS = 1000;
let _trimState = { path: null, appendsSinceTrim: 0 };

// Another writer (git checkout, merge-scraper-spend-ledger, a second process's
// trim) may leave the file without a final newline; a plain append would then
// glue two rows into one unparseable line. One-byte read, no full scan.
function _endsWithoutNewline(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const { size } = fs.fstatSync(fd);
    if (size === 0) return false;
    const b = Buffer.alloc(1);
    fs.readSync(fd, b, 0, 1, size - 1);
    return b[0] !== 0x0a;
  } catch { return false; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch { /* ignore */ } }
}

function _appendLedgerLine(record) {
  const ledgerPath = _ledgerPath();
  try {
    const line = JSON.stringify(record);
    if (_trimState.path === ledgerPath && _trimState.appendsSinceTrim < TRIM_EVERY_APPENDS) {
      fs.appendFileSync(ledgerPath, (_endsWithoutNewline(ledgerPath) ? '\n' : '') + line + '\n');
      _trimState.appendsSinceTrim++;
      return;
    }
    fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
    let lines = [];
    try {
      lines = fs.readFileSync(ledgerPath, 'utf8').split('\n').filter(Boolean);
    } catch { /* first write */ }
    lines.push(line);
    lines = trimLedgerLines(lines);
    fs.writeFileSync(ledgerPath, lines.join('\n') + '\n');
    _trimState = { path: ledgerPath, appendsSinceTrim: 0 };
  } catch {
    // Ledger persistence must never break scraping — the stdout line still fired.
    // Force a full rewrite next time (e.g. the file was deleted under us).
    _trimState = { path: null, appendsSinceTrim: 0 };
  }
}

/**
 * Record one provider call: emits `[<TAG> Call] {...}` to stdout (same
 * contract as bd-telemetry.js) AND appends a durable row to
 * data/audit/scraper-spend-ledger.jsonl.
 * @param {Object} opts
 * @param {'brightdata'|'scrapingbee'|'scrapingdog'|'browserbase'} opts.provider
 * @param {string} [opts.url] - target URL (host extracted automatically)
 * @param {string} [opts.host] - explicit host (overrides url-derived host)
 * @param {string} [opts.caller] - explicit caller label (browserbase chokepoint); otherwise derived from argv[1]
 * @param {string} [opts.fn] - provider function/tier (e.g. 'web-unlocker', 'page', 'session')
 * @param {boolean} opts.success
 * @param {number|string|null} [opts.status]
 * @param {number|null} [opts.credits] - SB/SD credit cost
 * @param {string|null} [opts.fallbackFrom]
 * @param {Object} [opts.breaker] - SERP consecutive-failure state after this outcome
 * @param {string|null} [opts.purpose] - free-text reason (Browserbase userMetadata parity)
 * @param {string|null} [opts.outletId] - outlet id, otherwise inherited from discovery context
 * @param {'review-text'|'discovery'|null} [opts.category] - Browserbase only (BRO-3097): distinguishes a
 *   Tier-1.5 paywalled review-text fetch from an aggregator-discovery session (BWW/Stagedoor/WE listing
 *   crawls). Null for every other provider — they don't have this split.
 */
/** URL without query/fragment, capped at 300 chars, for ledger rows. */
function _ledgerUrl(u) {
  try {
    const parsed = new URL(String(u));
    return (parsed.origin + parsed.pathname).slice(0, 300); // drops userinfo, query, fragment
  } catch {
    return String(u).split('#')[0].split('?')[0].replace(/^[a-z]+:\/\/[^/@]*@/i, '').slice(0, 300);
  }
}

/** BRO-8932: stable 10-char hash of a SERP query (case/space-folded) + geo + page + dated flag. */
function serpQueryHash(query, geo, page, dated, kind) {
  const k = [String(query || '').trim().toLowerCase().replace(/\s+/g, ' '), geo || '', page || 0, dated ? 'd' : '', kind || ''].join('|');
  return require('crypto').createHash('sha1').update(k).digest('hex').slice(0, 10);
}

function recordProviderCall(opts) {
  if (process.env.BD_TELEMETRY_DISABLED === '1') return;
  try {
    opts = opts || {};
    const provider = opts.provider || 'unknown';
    const tag = TAG_BY_PROVIDER[provider] || provider.toUpperCase();
    const outletId = opts.outletId || _spendShow.getStore()?.outletId;
    const record = {
      ts: new Date().toISOString(),
      provider,
      script: opts.caller || _scriptName(),
      workflow: process.env.GITHUB_WORKFLOW || null,
      host: opts.host || _hostOf(opts.url),
      fn: opts.fn || 'unknown',
      success: opts.success === true,
      status: opts.status ?? null,
      credits: opts.credits ?? null,
      elapsed_ms: Number.isFinite(opts.elapsed_ms) && opts.elapsed_ms >= 0 ? opts.elapsed_ms : null,
      fallback_from: currentSpendFallback(opts.fallbackFrom),
      purpose: opts.purpose || process.env.SCRAPER_SPEND_PURPOSE || null, // env: per-show tag, see spend-purpose.js
      category: opts.category || null,
      showId: currentSpendShowId(opts.showId),
      ...(outletId ? { outletId: String(outletId).toLowerCase() } : {}),
      ...(typeof opts.host === 'string' && opts.host.startsWith('serp.') ? { run_id: SERP_RUN_ID, run_seq: ++_serpRunSequence } : {}),
      // BRO-6867: browserbase only (row-size budget, BRO-6990). Query and
      // fragment dropped: NYT gift tokens live there and the ledger is committed.
      ...(provider === 'browserbase' && typeof opts.url === 'string' && opts.url ? { url: _ledgerUrl(opts.url) } : {}),
      // BRO-8932: short query hash on SERP rows so repeat rate per script is measurable (no query text in the committed ledger).
      ...(opts.qh ? { qh: String(opts.qh).slice(0, 12) } : {}),
      ...(opts.breaker ? { breaker: opts.breaker } : {}),
      // Optional small diagnostic object (BRO-3344: why a SERP call failed).
      ...(opts.detail ? { detail: opts.detail } : {}),
    };
    console.log(`[${tag} Call] ${JSON.stringify(record)}`);
    _appendLedgerLine(record);
  } catch {
    // Telemetry must never break scraping.
  }
}

/** Mirrors legacy recordBdCall(opts: {url|host, fn, success, status, fallbackFrom}). */
function recordBdCall(opts) {
  opts = opts || {};
  recordProviderCall({ ...opts, provider: 'brightdata', fn: opts.fn || 'web-unlocker' });
}

/** Mirrors legacy recordSbCall(opts: {url|host, fn, success, status, credits}). */
function recordSbCall(opts) {
  opts = opts || {};
  recordProviderCall({ ...opts, provider: 'scrapingbee', fn: opts.fn || 'page' });
}

/** Mirrors legacy recordSdCall(opts: {url|host, fn, success, status, credits}). */
function recordSdCall(opts) {
  opts = opts || {};
  recordProviderCall({ ...opts, provider: 'scrapingdog', fn: opts.fn || 'page' });
}

/** New: recordBbCall(opts: {caller, host, purpose, category, success, status}) — called only from browserbase-session.js. */
function recordBbCall(opts) {
  opts = opts || {};
  recordProviderCall({ ...opts, provider: 'browserbase', fn: 'session' });
}

// ---------- pure reducers (fixture-tested, no I/O) ----------

/** "YYYY-MM-DD" from an ISO timestamp. */
function _dayOf(ts) {
  return typeof ts === 'string' ? ts.slice(0, 10) : null;
}

// `scope` is a UTC day ('YYYY-MM-DD') or a { from, to } ISO window (from
// inclusive, to exclusive). ScrapingBee/Scrapingdog billing is a counter
// delta between two readings ~24h apart, not a UTC day, so their attribution
// compares against ledger rows in that same window (check-provider-spend.js).
function _inScope(ts, scope) {
  if (typeof scope === 'string') return _dayOf(ts) === scope;
  return typeof ts === 'string' && !!scope && ts >= scope.from && ts < scope.to;
}

/**
 * Count ledger calls per provider for one UTC day.
 * @param {Array<Object>} ledgerRecords - raw parsed ledger lines
 * @param {string} day - "YYYY-MM-DD"
 * @returns {{[provider: string]: number}}
 */
// BRO-6898: scraper.js _recordRunMemo writes a zero-credit, success:false ledger row
// when its run memo latches a tier off. It is bookkeeping, not a provider call, so
// call counts, top-caller shares, tier-skip drift and spend caps must not count it.
// A skip row that carries credits is billing activity and stays counted.
const RUN_MEMO_SKIP = 'run-memo-skip';
function isMemoSkip(rec) {
  return !!rec && (rec.fn === RUN_MEMO_SKIP || rec.status === RUN_MEMO_SKIP) && !(rec.credits > 0);
}

function countCallsByProvider(ledgerRecords, day) {
  const counts = {};
  for (const r of ledgerRecords || []) {
    if (!r || !_inScope(r.ts, day) || isMemoSkip(r)) continue;
    counts[r.provider] = (counts[r.provider] || 0) + 1;
  }
  return counts;
}

/**
 * Top-N callers (by ledger call count) for one provider on one day.
 * @returns {Array<{script: string, count: number}>}
 */
function topCallers(ledgerRecords, day, provider, n = 5) {
  const counts = {};
  for (const r of ledgerRecords || []) {
    if (!r || !_inScope(r.ts, day) || r.provider !== provider || isMemoSkip(r)) continue;
    const key = r.script || 'unknown';
    counts[key] = (counts[key] || 0) + 1;
  }
  return Object.entries(counts)
    .map(([script, count]) => ({ script, count }))
    .sort((a, b) => b.count - a.count || a.script.localeCompare(b.script))
    .slice(0, n);
}

/**
 * Sum ledger `credits` per provider for one UTC day. This is the numerator
 * ScrapingBee/Scrapingdog attribution must use (S0-T1): those two providers
 * bill by credit, not by call, so a 25-credit SERP row and a 1-credit page
 * row are not interchangeable units. countCallsByProvider() stays row-count
 * based for Browserbase (counted per session, billed per browser-hour) and Bright Data (billed per
 * request) — both of those are 1 unit = 1 billed thing.
 * @returns {{[provider: string]: number}}
 */
function creditsByProvider(ledgerRecords, day) {
  const sums = {};
  for (const r of ledgerRecords || []) {
    if (!r || !_inScope(r.ts, day)) continue;
    const credits = typeof r.credits === 'number' && Number.isFinite(r.credits) ? r.credits : 0;
    sums[r.provider] = (sums[r.provider] || 0) + credits;
  }
  return sums;
}

/**
 * Top-N callers BY CREDITS SPENT for one provider on one day — the
 * credit-weighted counterpart to topCallers(), used for scrapingbee/
 * scrapingdog where a caller's row count says nothing about its cost (one
 * 25-credit SERP row can outweigh 20 one-credit page rows).
 * @returns {Array<{script: string, credits: number}>}
 */
function topCallersByCredits(ledgerRecords, day, provider, n = 5) {
  const sums = {};
  for (const r of ledgerRecords || []) {
    if (!r || !_inScope(r.ts, day) || r.provider !== provider) continue;
    const key = r.script || 'unknown';
    const credits = typeof r.credits === 'number' && Number.isFinite(r.credits) ? r.credits : 0;
    sums[key] = (sums[key] || 0) + credits;
  }
  return Object.entries(sums)
    .map(([script, credits]) => ({ script, credits }))
    .sort((a, b) => b.credits - a.credits || a.script.localeCompare(b.script))
    .slice(0, n);
}

/** Providers billed by credit, not by call — the set that must divide credits
 * by credits in computeAttributedPct() rather than call count by credits. */
const CREDIT_BILLED_PROVIDERS = new Set(['scrapingbee', 'scrapingdog']);

/**
 * BRO-3097: providers whose ledger rows carry a bounded, known set of `host`
 * values worth splitting the daily aggregate on (provider-spend-core.js's
 * aggregateLedgerByDay()). Browserbase only touches ~15-20 known outlet/
 * aggregator hosts; brightdata/scrapingbee/scrapingdog hit dozens of review-
 * outlet hosts per script per day (20,886-row ledger sample: scrapingdog
 * alone spans 60 distinct hosts), so adding host to their grouping key would
 * multiply that aggregate's row count past the "tiny, bounded" cardinality
 * its own docstring promises, for a host-level split nobody has asked for.
 */
const HOST_DIMENSION_PROVIDERS = new Set(['browserbase']);

/**
 * ScrapingBee bills 0 credits for auth/plan failures (401/402) and
 * connection-level errors ('error') — those requests never reach SB's proxy.
 * Everything else (including a non-2xx response FROM the target site, and a
 * timeout once the request was sent) bills the full tier price. This was
 * already hand-duplicated in reddit-api.js and site-search-discovery.js;
 * centralized here (S0-T5 review finding) so new direct-SB callers don't
 * reinvent — or omit — the same zero-credit exception and end up mixing
 * "0 on any failure" and "full credits on any failure" for equivalent
 * outcomes, which skews credit-based attribution (S0-T1) in opposite
 * directions depending on which caller happened to fail.
 */
function sbBilledCredits(status, credits) {
  return (status === 401 || status === 402 || status === 'error') ? 0 : credits;
}

/**
 * Scrapingdog bills only successful requests: the A0 billing probe (#213)
 * confirmed SD failures are free, and both SD call sites (scraper.js
 * fetchWithScrapingdog, url-discovery.js _serpViaScrapingdog) already rely on
 * that for their retry policy — yet until BRO-3325's what-else pass
 * (2026-09-15) they still BOOKED failures at full tier cost in the spend
 * ledger: ~9,900 phantom credits in 7 days (4,334 of them SD's own "Oops!
 * Something went wrong. You won't be charged for this request" 400/500s),
 * skewing the weekly cost-watch attribution. Same shape and home as
 * sbBilledCredits so the two providers' failure rows stay comparable and a
 * third SD caller cannot omit the rule. Per-run SD_CREDIT_BUDGET accounting in
 * scraper.js deliberately still counts attempts (conservative) — this rule is
 * for the ledger only.
 */
function sdBilledCredits(success, credits) {
  return success ? credits : 0;
}

/**
 * The billing-count field to compare ledger counts against, per provider, as
 * produced by provider-spend-core.js's computeDayRecord().
 *
 * BRO-8511: SB/SD prefer windowCredits, the raw counter delta over the real
 * sample window, set only on a retimed reading. dayCredits is then pro-rated to
 * 24h, while the ledger side (check-provider-spend.js creditScope) sums the whole
 * prev.capturedAt -> capturedAt window, so dividing the two inflated attribution
 * (2026-11-22 SB: 34.5h window, recorded 100%, real ~75%).
 */
const windowedCredits = (p) => (typeof p.windowCredits === 'number' ? p.windowCredits : p.dayCredits);
const BILLING_COUNT_FIELD = {
  browserbase: (p) => p.sessions,
  brightdata: (p) => (p.serpReqs != null && p.unlockerReqs != null ? p.serpReqs + p.unlockerReqs : null),
  scrapingbee: windowedCredits,
  scrapingdog: windowedCredits,
};

/**
 * attributedPct = ledger call count / billing-API count, per provider, for one
 * day. This is the completeness metric task #752 exists to create: "we
 * believe we track everything" becomes a number that fails loudly.
 *
 * @param {Object} ledgerCounts - { [provider]: count } from countCallsByProvider()
 *   — the numerator for browserbase (sessions) and brightdata (requests),
 *   where 1 ledger row IS 1 billed unit.
 * @param {Object} billingRecord - one day's record.providers from provider-spend-daily.jsonl
 *   (shape: { browserbase: {status, sessions}, brightdata: {status, serpReqs, unlockerReqs}, ... })
 * @param {Object} [ledgerCredits] - { [provider]: totalCredits } from creditsByProvider()
 *   — the numerator for scrapingbee/scrapingdog. Billed in credits (a SERP call
 *   can cost 25x a plain page call), so dividing ROW COUNT by billed CREDITS
 *   silently understated attribution by up to 25x (S0-T1; the 1-3% headline
 *   this function originally produced was largely this units bug).
 * @returns {{[provider: string]: number|null}} null = cannot be computed (billing
 *   unmeasurable, or billing count is 0 with ledger also 0 — a genuine zero-spend
 *   day is reported as 1.0, not null, since 0/0 IS full coverage of nothing spent)
 */
function computeAttributedPct(ledgerCounts, billingRecord, ledgerCredits) {
  const out = {};
  for (const provider of Object.keys(BILLING_COUNT_FIELD)) {
    const p = billingRecord && billingRecord[provider];
    if (!p || p.status !== 'ok') { out[provider] = null; continue; }
    const billingCount = BILLING_COUNT_FIELD[provider](p);
    if (billingCount == null) { out[provider] = null; continue; }
    const ledgerCount = CREDIT_BILLED_PROVIDERS.has(provider)
      ? (ledgerCredits && ledgerCredits[provider]) || 0
      : (ledgerCounts[provider] || 0);
    if (billingCount === 0) { out[provider] = ledgerCount === 0 ? 1 : null; continue; }
    out[provider] = Math.min(1, ledgerCount / billingCount);
  }
  return out;
}

module.exports = {
  serpQueryHash,
  resolveLedgerPath: _ledgerPath,
  recordProviderCall,
  withSpendShow,
  withSpendOutlet,
  currentSpendShowId,
  showIdFromArgv,
  adoptArgvShow,
  withSpendFallback,
  currentSpendFallback,
  recordBdCall,
  recordSbCall,
  recordSdCall,
  recordBbCall,
  RUN_MEMO_SKIP,
  isMemoSkip,
  countCallsByProvider,
  topCallers,
  creditsByProvider,
  topCallersByCredits,
  computeAttributedPct,
  CREDIT_BILLED_PROVIDERS,
  HOST_DIMENSION_PROVIDERS,
  BILLING_COUNT_FIELD,
  sbBilledCredits,
  sdBilledCredits,
  LEDGER_PATH,
  MAX_LEDGER_LINES,
  trimLedgerLines,
  TRIM_EVERY_APPENDS,
  _resetLedgerTrimStateForTests: () => { _trimState = { path: null, appendsSinceTrim: 0 }; },
  HARD_MAX_LEDGER_LINES,
};
