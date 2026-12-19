'use strict';
/**
 * verify-prepass-guard.js (BRO-8525): an acceptance check must prove the card's
 * OWN problem is fixed, so it has to be able to fail before the work.
 *
 * Two ways a VERIFY cannot do that:
 *   1. GENERIC: a project-wide check (validate-data, tsc, lint, a whole-suite
 *      `node --test`) goes green or red for reasons unrelated to the card.
 *   2. PRE-PASSING: the check already passes on origin/main before any work
 *      (BRO-8524: a new unit test passed at filing while the card's real goal,
 *      6 slow-market FAIL rows, was untouched).
 *
 * Three consumers share this file so they cannot drift:
 *   - filing (linear-issue-create.js, session cards): refuse both; an explicit
 *     override reason records a VERIFY-PREPASSED marker on the card;
 *   - the Done gate (linear-done-gate.js): a close that rides on the marked
 *     command is not evidence of the fix;
 *   - the nightly recheck auto-close (autonomous-recheck-core.js decideAutoClose).
 * The open-backlog sweep uses isGenericVerify + the marker to classify cousins.
 *
 * The generic list extends done-evidence-audit.js NON_PROBATIVE_RE (one regex,
 * not a fourth copy).
 */

const { NON_PROBATIVE_RE } = require('./done-evidence-audit.js');

// A test-file path argument: anything ending in a script extension.
// A glob (`*.test.mjs`) names a suite, not one file, and `--test-name-pattern=x.js` is a filter value.
const TEST_FILE_ARG_RE = /(?:^|\s)[^\s*?{}\[\]=]+\.(?:m?[jt]s|tsx|cjs|sh)['"]?(?=\s|$)/;
const MORE_GENERIC_RE = /^\s*(?:node\s+scripts\/validate-data\.js|npm\s+(?:run\s+)?(?:test|build|lint)(?=\s|$)|npx\s+next\s+build|node\s+scripts\/run-unit-tests\.js)\b/;

/** `node --test`, `node --test scripts/`, `node --test scripts/lib/*.test.mjs`-less: runs a suite, not one file. */
function isWholeSuiteNodeTest(cmd) {
  const c = lastRealCommand(cmd);
  if (!/^(?:node|npx\s+tsx)\s+--test\b/.test(c)) return false;
  // `--import ./setup.mjs` / `--require x` take a value that is not a test file.
  const rest = c.replace(/^(?:node|npx\s+tsx)\s+--test\b/, '').replace(/(?:^|\s)(?:--import|--require|-r|--loader|--test-reporter|--experimental-loader)(?:=|\s+)\S+/g, ' ');
  return !TEST_FILE_ARG_RE.test(rest);
}

/**
 * The last real command of a compound VERIFY: split on && and ;, drop leading `cd <dir>`
 * and VAR=value prefixes. `cd x && npm test` -> `npm test`; `FOO=1 npm test` -> `npm test`.
 */
function lastRealCommand(cmd) {
  const parts = String(cmd || '').split(/&&|;/).map((p) => p.trim()).filter(Boolean);
  for (let i = parts.length - 1; i >= 0; i--) {
    let p = parts[i];
    const envRe = /^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+/;
    while (envRe.test(p)) p = p.replace(envRe, '');
    if (/^cd(?:\s.*)?$/.test(p)) continue;
    if (/^(?:echo|true|:)(?:\s.*)?$/.test(p)) continue; // a trailing no-op must not hide the check before it
    if (p) return p;
  }
  return String(cmd || '').trim();
}

/** True for a project-wide check that cannot tell this card's problem from any other. */
function isGenericVerify(cmd) {
  const c = lastRealCommand(cmd);
  if (!c) return false;
  // A card-specific npm script (`npm run test:foo`, `lint:ci`) is not the project-wide check.
  if (/^\s*npm\s+run\s+[\w-]+:/.test(c)) return false;
  return NON_PROBATIVE_RE.test(c) || MORE_GENERIC_RE.test(c) || isWholeSuiteNodeTest(c);
}

const norm = (s) => String(s || '').replace(/`/g, '').replace(/\s+/g, ' ').trim();

// VERIFY-PREPASSED: <sha> `<cmd>` | <reason>
const MARKER_RE = /^[ \t]*VERIFY-PREPASSED:[ \t]*(\S+)[ \t]+`([^`\n]+)`[ \t]*\|[ \t]*(.*)$/gm;

function buildPrepassMarker({ sha, cmd, reason }) {
  return `VERIFY-PREPASSED: ${sha || 'unknown'} \`${norm(cmd)}\` | ${String(reason || 'passes before the work').replace(/\s+/g, ' ').trim()}`;
}

function parsePrepassMarkers(texts) {
  const out = [];
  for (const t of Array.isArray(texts) ? texts : [texts]) {
    for (const m of String(t || '').matchAll(MARKER_RE)) out.push({ sha: m[1], cmd: norm(m[2]), reason: m[3].trim() });
  }
  return out;
}

/** True when the card carries a VERIFY-PREPASSED marker for exactly this command. */
function isPrepassed(cmd, texts) {
  const want = norm(cmd);
  return !!want && parsePrepassMarkers(texts).some((m) => m.cmd === want);
}

/**
 * Why this body's VERIFY cannot prove the work, or null. PURE given `run`.
 * `run(cmd)` returns { status: 'pass'|'fail'|'unverifiable', sha? }; anything but
 * 'pass' (or no runner) is "cannot tell": fail open, a filing is never blocked by a hiccup.
 * @returns {{kind:'generic'|'prepassed', cmd:string, sha?:string, reason:string}|null}
 */
function filingVerifyFinding(body, { run, evaluate } = {}) {
  const ev = (evaluate || require('./verify-gate.js').evaluateVerifiability)(body || '', []);
  if (!ev.armed || !ev.cmd) return null;
  if (isGenericVerify(ev.cmd)) {
    return {
      kind: 'generic',
      cmd: ev.cmd,
      reason: `VERIFY "${ev.cmd}" is a project-wide check: it goes green or red for reasons unrelated to this card, so it cannot prove this card's problem is fixed`,
    };
  }
  if (typeof run !== 'function') return null;
  const r = run(ev.cmd);
  if (!r || r.status !== 'pass') return null;
  return {
    kind: 'prepassed',
    cmd: ev.cmd,
    sha: r.sha,
    reason: `VERIFY "${ev.cmd}" already passes on origin/main before any work, so it cannot tell done from not done`,
  };
}

const HOW_TO_FIX = 'Name a check that FAILS before the work and passes after: a test file this card creates (add a CREATES: line), '
  + 'or a card-specific probe such as check-health-row-absent.js. A delayed-effect card whose check should only start passing later '
  + 'is fine (it fails now). If the passing check is intended anyway, re-file with --verify-already-passes "<why>": the card then carries a '
  + 'VERIFY-PREPASSED marker and the Done gate and nightly recheck will not accept that command as proof';

/**
 * Local-only oracle (BRO-3613: no fetch at creation). Runs the command in a throwaway
 * detached worktree of the local origin/main ref, so uncommitted work in the filing
 * session (including the card's own new test) cannot make it pass. Fails open.
 */
function defaultRunPrepass(cmd, { repo = require('path').join(__dirname, '..', '..'), timeoutMs = 60 * 1000 } = {}) {
  const { execFileSync } = require('child_process');
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  let wt = null;
  try {
    const sha = execFileSync('git', ['rev-parse', '--verify', '-q', 'origin/main'], { cwd: repo, encoding: 'utf8', timeout: 10000 }).trim();
    if (!sha) return { status: 'unverifiable' };
    try { execFileSync('git', ['worktree', 'prune'], { cwd: repo, stdio: 'ignore', timeout: 10000 }); } catch { /* best effort: clears a worktree a killed run left behind */ }
    wt = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-prepass-'));
    fs.rmSync(wt, { recursive: true, force: true });
    execFileSync('git', ['worktree', 'add', '--detach', '-q', wt, sha], { cwd: repo, stdio: 'ignore', timeout: 30000 });
    // A cloud or secondary worktree has no node_modules of its own: fall back to the main checkout's.
    let nm = path.join(repo, 'node_modules');
    if (!fs.existsSync(nm)) {
      try {
        const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: repo, encoding: 'utf8', timeout: 10000 }).trim();
        nm = path.join(path.dirname(common), 'node_modules');
      } catch { /* no fallback */ }
    }
    if (fs.existsSync(nm) && !fs.existsSync(path.join(wt, 'node_modules'))) fs.symlinkSync(nm, path.join(wt, 'node_modules'));
    const { runVerify } = require('./acceptance-check-core.js');
    const r = runVerify(wt, cmd, { attempts: 1, timeoutMs, prepared: fs.existsSync(path.join(wt, 'node_modules')) });
    return { status: r.status, sha };
  } catch {
    return { status: 'unverifiable' };
  } finally {
    if (wt) {
      try { execFileSync('git', ['worktree', 'remove', '--force', wt], { cwd: repo, stdio: 'ignore', timeout: 30000 }); } catch { /* best effort */ }
      try { fs.rmSync(wt, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  }
}

/**
 * The comment bodies the Done gate reads. getIssue() returns only the newest 20; a VERIFY-PREPASSED
 * marker older than that must still count, so a full window triggers a complete read (`listAll(identifier)`
 * returns comment nodes). Any failure keeps the newest-20 read.
 */
async function gateCommentBodies(issue, listAll) {
  const { sortedCommentBodies } = require('./linear-dispatch.js');
  const base = sortedCommentBodies(issue);
  const have = (issue && issue.comments && issue.comments.nodes) || [];
  if (have.length < 20 || typeof listAll !== 'function') return base;
  try {
    const all = await listAll(issue.identifier);
    return all && all.length ? sortedCommentBodies({ comments: { nodes: all } }) : base;
  } catch { return base; }
}

module.exports = {
  norm,
  gateCommentBodies,
  isGenericVerify,
  isWholeSuiteNodeTest,
  buildPrepassMarker,
  parsePrepassMarkers,
  isPrepassed,
  filingVerifyFinding,
  defaultRunPrepass,
  HOW_TO_FIX,
};
