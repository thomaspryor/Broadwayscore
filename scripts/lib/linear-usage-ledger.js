/**
 * Per-caller Linear API usage ledger (BRO-8845).
 *
 * The shared personal Linear key allows 2500 requests/hour. CI workflows,
 * cloud workers and the Codex runner all spend from it, and nothing recorded
 * who. This module counts every HTTP request to api.linear.app by caller
 * (script basename + GITHUB_WORKFLOW) and operation, and remembers the
 * X-RateLimit-Requests-Remaining header Linear returns.
 *
 * Contract: fail-open. Nothing here may throw into a transport, touch the
 * network, or change a request. record() is synchronous and cheap; the single
 * flush happens at process exit (appendFileSync only).
 *
 * Output: one JSONL row per process, appended to LINEAR_USAGE_LEDGER_FILE
 * (default: <os.tmpdir()>/linear-usage-ledger.jsonl). In GitHub Actions the
 * row is also printed as one "[linear-ledger]" line so the workflow log shows
 * the spend. scripts/linear-usage-report.js aggregates rows.
 * Opt out: LINEAR_USAGE_LEDGER_DISABLED=1.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

/** Caller identity: "<script>|<workflow>". Pure. */
function callerKey({ argv = process.argv, env = process.env } = {}) {
  const script = argv && argv[1] ? path.basename(String(argv[1])) : 'unknown';
  const workflow = (env && env.GITHUB_WORKFLOW) || 'local';
  return `${script}|${workflow}`;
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
      state.requests += 1;
      const s = String(status === undefined || status === null ? 'error' : status);
      state.status[s] = (state.status[s] || 0) + 1;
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
      rateLimited: state.status['429'] || 0,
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
    return `[linear-ledger] caller=${s.caller} requests=${s.requests} 429s=${s.rateLimited} remaining=${s.remainingLast ?? 'n/a'}/${s.limit ?? 'n/a'} top=${top}`;
  }

  return { record, snapshot, summaryLine };
}

function ledgerFile(env = process.env) {
  return env.LINEAR_USAGE_LEDGER_FILE || path.join(os.tmpdir(), 'linear-usage-ledger.jsonl');
}

/** Append one row. Fail-open; returns true when written. */
function flush(ledger, { env = process.env, appendFile = fs.appendFileSync, log = console.error } = {}) {
  try {
    if (env.LINEAR_USAGE_LEDGER_DISABLED === '1') return false;
    const snap = ledger.snapshot();
    if (!snap.requests) return false;
    appendFile(ledgerFile(env), JSON.stringify(snap) + '\n');
    if (env.GITHUB_ACTIONS === 'true') log(ledger.summaryLine());
    return true;
  } catch {
    return false;
  }
}

// ── process-wide singleton shared by both transports ───────────────────────
let shared = null;
let exitHooked = false;

function getSharedLedger() {
  if (!shared) shared = createLedger();
  if (!exitHooked && process.env.LINEAR_USAGE_LEDGER_DISABLED !== '1') {
    exitHooked = true;
    // 'exit' fires for process.exit() too; appendFileSync is allowed there.
    process.on('exit', () => flush(shared));
  }
  return shared;
}

/** What the transports call after each fetch attempt. Never throws. */
function recordRequest(info) {
  try {
    getSharedLedger().record(info);
  } catch {
    /* fail open */
  }
}

function resetSharedLedgerForTests() {
  shared = null;
}

module.exports = {
  callerKey,
  operationName,
  createLedger,
  flush,
  ledgerFile,
  recordRequest,
  getSharedLedger,
  resetSharedLedgerForTests,
};
