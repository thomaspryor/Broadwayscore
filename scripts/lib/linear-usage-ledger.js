/**
 * Per-caller Linear API usage ledger (BRO-8845).
 *
 * The shared personal Linear key allows 2500 requests/hour. CI workflows,
 * cloud workers and the Codex runner all spend from it, and nothing recorded
 * who. This module counts every HTTP request to the Linear GraphQL host by caller
 * (script basename + GITHUB_WORKFLOW) and operation, and remembers the
 * X-RateLimit-Requests-Remaining header Linear returns.
 *
 * Contract: fail-open. Nothing here may throw into a transport, touch the
 * network, or change a request. record() is synchronous and cheap; the file
 * flush happens at process exit (appendFileSync only).
 *
 * Output: one JSONL row per process, appended to LINEAR_USAGE_LEDGER_FILE
 * (default: <repo>/.linear-usage-ledger.jsonl). In GitHub Actions the
 * row is also printed as one "[linear-ledger]" line so the workflow log shows
 * the spend. scripts/linear-usage-report.js aggregates rows.
 * Each attempt also emits a "[linear-request]" JSON log before exit, including
 * outside CI, so a running worker can be identified during a drain (BRO-8857).
 * These are cumulative diagnostics, not extra ledger rows: the report ignores
 * them to avoid counting requests twice. No request variables or bodies are logged.
 * Opt out: LINEAR_USAGE_LEDGER_DISABLED=1.
 */

// hygiene-fetch-timeout-ok: trackedFetch forwards the caller's init unchanged; both transports pass signal: AbortSignal.timeout(...)
const fs = require('fs');
const path = require('path');

/** Caller identity: "<script>|<workflow>". Pure. */
function callerKey({ argv = process.argv, env = process.env } = {}) {
  const script = argv && argv[1] ? path.basename(String(argv[1])) : 'unknown';
  const workflow = (env && env.GITHUB_WORKFLOW) || 'local';
  const job = env && env.GITHUB_JOB ? `#${env.GITHUB_JOB}` : '';
  return `${script}|${workflow}${job}`;
}

/** A short operation label from GraphQL text: "mutation commentCreate", "query issue". Pure. */
function operationName(query) {
  const text = String(query || '');
  const m = /\b(query|mutation)\s*([A-Za-z_]\w*)?\s*(?:\([^)]*\))?\s*\{\s*([A-Za-z_]\w*)?/.exec(text);
  if (!m) return 'unknown';
  return `${m[1]} ${m[2] || m[3] || 'anonymous'}`;
}

function headerValue(headers, name) {
  if (!headers) return null;
  let raw = null;
  try {
    raw = typeof headers.get === 'function' ? headers.get(name) : headers[name] ?? headers[name.toLowerCase()];
  } catch {
    return null;
  }
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function createLedger({ caller = callerKey(), now = () => Date.now() } = {}) {
  const state = {
    caller,
    startedAt: now(),
    requests: 0,
    status: {},
    ops: {},
    remainingMin: null,
    remainingLast: null,
    limit: null,
  };

  function record({ query, status, headers } = {}) {
    try {
      const bodyOnly = status === '429-body';
      if (!bodyOnly) state.requests += 1;
      const s = String(status === undefined || status === null ? 'error' : status);
      state.status[s] = (state.status[s] || 0) + 1;
      if (bodyOnly) return;
      const op = operationName(query);
      state.ops[op] = (state.ops[op] || 0) + 1;
      const remaining = headerValue(headers, 'x-ratelimit-requests-remaining');
      if (remaining !== null) {
        state.remainingLast = remaining;
        state.remainingMin = state.remainingMin === null ? remaining : Math.min(state.remainingMin, remaining);
      }
      const limit = headerValue(headers, 'x-ratelimit-requests-limit');
      if (limit !== null) state.limit = limit;
    } catch {
      /* fail open */
    }
  }

  function snapshot() {
    return {
      caller: state.caller,
      startedAt: new Date(state.startedAt).toISOString(),
      durationMs: now() - state.startedAt,
      requests: state.requests,
      rateLimited: (state.status['429'] || 0) + (state.status['429-body'] || 0),
      status: { ...state.status },
      ops: { ...state.ops },
      remainingMin: state.remainingMin,
      remainingLast: state.remainingLast,
      limit: state.limit,
    };
  }

  function summaryLine() {
    const s = snapshot();
    const top = Object.entries(s.ops)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([k, v]) => `${k}=${v}`)
      .join(',');
    return `[linear-ledger] caller=${s.caller} requests=${s.requests} 429s=${s.rateLimited} remaining=${s.remainingLast ?? 'n/a'}/${s.limit ?? 'n/a'} min=${s.remainingMin ?? 'n/a'} top=${top}`;
  }

  return { record, snapshot, summaryLine };
}

/**
 * The main checkout's root for a repo dir (BRO-8846). In a git worktree, .git
 * is a file "gitdir: <main>/.git/worktrees/<name>"; rows written there used to
 * land in the worktree's own ledger, which the report never read and which is
 * deleted with the worktree (5778 requests across 38 worktrees on 2026-12-09).
 * Any read or parse failure returns the dir unchanged. Pure apart from readFile.
 * Note: rows are also skipped under node --test (see flush), so a test that
 * drives a real script against the live API is not counted.
 */
function mainRepoRoot(dir, readFile = (f) => fs.readFileSync(f, 'utf8')) {
  try {
    const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFile(path.join(dir, '.git')));
    if (!m) return dir;
    // Relative gitdirs (worktree.useRelativePaths) are relative to the worktree.
    const gitdir = path.resolve(dir, m[1]);
    if (path.basename(path.dirname(gitdir)) !== 'worktrees') return dir; // submodule etc.
    const common = path.dirname(path.dirname(gitdir));
    // <main>/.git -> <main>; a bare repo's common dir is itself the root.
    return path.basename(common) === '.git' ? path.dirname(common) : common;
  } catch {
    return dir; // .git is a directory (main checkout) or absent
  }
}

function ledgerFile(env = process.env, { repoDir = path.join(__dirname, '..', '..'), readFile } = {}) {
  // Anchored to the main checkout, not cwd, tmpdir or the worktree (gitignored),
  // so worktrees and scripts run from other directories land in one file. A
  // read-only repo dir only loses the file row: flush() swallows the failure.
  return env.LINEAR_USAGE_LEDGER_FILE || path.join(mainRepoRoot(repoDir, readFile), '.linear-usage-ledger.jsonl');
}

/** Append one row. Fail-open; returns true when written. */
function flush(ledger, { env = process.env, appendFile = fs.appendFileSync, log = console.error } = {}) {
  try {
    if (env.LINEAR_USAGE_LEDGER_DISABLED === '1') return false;
    // Under node --test the transports run against stubbed fetches: 1902 of
    // 1976 test-caller requests in worktree ledgers had no rate-limit header
    // (BRO-8846). Keep them out of the shared file unless a test names one.
    if (env.NODE_TEST_CONTEXT && !env.LINEAR_USAGE_LEDGER_FILE) return false;
    const snap = ledger.snapshot();
    if (!snap.requests) return false;
    let wrote = true;
    if (env.GITHUB_ACTIONS === 'true') {
      // CI runners are ephemeral: the log line and the step summary are the
      // durable channels (scripts/linear-usage-report.js parses either), so
      // they are emitted before, and independently of, the file append.
      try { log(ledger.summaryLine()); } catch { /* still write the summary and ledger */ }
      try { if (env.GITHUB_STEP_SUMMARY) appendFile(env.GITHUB_STEP_SUMMARY, ledger.summaryLine() + '\n'); } catch { /* fail open */ }
    }
    try { appendFile(ledgerFile(env), JSON.stringify(snap) + '\n'); } catch { wrote = false; }
    return wrote;
  } catch {
    return false;
  }
}

// ── process-wide singleton shared by both transports ───────────────────────
let shared = null;
let exitHooked = false;
let diagnosticSink;

// For CLIs that suppress nested logs containing private board data. Only
// ledger-generated lines use this writer. Other callers keep console.error.
function setDiagnosticSink(write) {
  if (typeof write !== 'function') throw new TypeError('Expected a diagnostic writer');
  diagnosticSink = write;
}

function flushShared() {
  flush(shared, { log: diagnosticSink });
}

function getSharedLedger() {
  if (!shared) shared = createLedger();
  if (!exitHooked && process.env.LINEAR_USAGE_LEDGER_DISABLED !== '1') {
    exitHooked = true;
    // 'exit' fires for process.exit() too; appendFileSync is allowed there.
    process.on('exit', flushShared);
  }
  return shared;
}

/** What the transports call after each fetch attempt. Never throws. */
function recordRequest(info) {
  try {
    const ledger = getSharedLedger();
    ledger.record(info);
    if (process.env.LINEAR_USAGE_LEDGER_DISABLED !== '1') {
      const snap = ledger.snapshot();
      const write = diagnosticSink || console.error;
      write('[linear-request] ' + JSON.stringify({
        caller: snap.caller,
        requests: snap.requests,
        status: info?.status ?? 'error',
        operation: operationName(info?.query),
        remaining: snap.remainingLast,
        rateLimited: snap.rateLimited,
      }));
    }
  } catch {
    /* fail open */
  }
}

/**
 * fetch() wrapper both Linear transports use. Records every attempt (network
 * failures as status 'network') and returns the response untouched.
 * Header/status reads are guarded: test stubs return bare { json }.
 */
async function trackedFetch(url, init, query, fetchFn = (...a) => fetch(...a)) {
  let res;
  try {
    res = await fetchFn(url, init);
  } catch (err) {
    recordRequest({ query, status: 'network' });
    throw err;
  }
  recordRequest({ query, status: res && res.status, headers: res && res.headers });
  return res;
}

/** A 200 whose GraphQL body is a rate-limit error: count it as a 429 too. */
function recordRateLimitedBody(query) {
  recordRequest({ query, status: '429-body' });
}

function resetSharedLedgerForTests() {
  process.off('exit', flushShared);
  diagnosticSink = undefined;
  shared = null;
  exitHooked = false;
}

module.exports = {
  setDiagnosticSink,
  callerKey,
  operationName,
  createLedger,
  flush,
  ledgerFile,
  mainRepoRoot,
  recordRequest,
  trackedFetch,
  recordRateLimitedBody,
  getSharedLedger,
  resetSharedLedgerForTests,
};
