/**
 * acceptance-check-core.js — run a card's OWN acceptance-criteria command
 * against a fresh, detached checkout of origin/main.
 *
 * Extracted from scripts/autonomous-acceptance-recheck.js (task #1003) because
 * a second caller now needs the identical behaviour at a different moment:
 *
 *   - autonomous-acceptance-recheck.js — nightly, shadow, many cards, one
 *     shared checkout.
 *   - notion-brain.js `update --status Done` — synchronous, one card, at the
 *     instant the card would close.
 *
 * Two copies of "check out origin/main and run the card's command" would drift
 * the moment one of them learned something (the exit-3 convention, the
 * retry-once rule, the shallow-clone fetch bound) — CLAUDE.md §15: one
 * implementation, require()d by both, and by the tests.
 *
 * Safety properties carried over verbatim from the recheck:
 *   - The command is UNTRUSTED text off a Notion card. It is re-validated
 *     against isSafeCheckCommand at RUN time, not just at capture time.
 *   - It runs with the secret-free, fake-HOME env the check gauntlet uses.
 *   - The worktree is disposable and DETACHED: it creates no branch and cannot
 *     disturb the calling checkout's state.
 *   - One retry before believing a failure — a transient flake must never
 *     manufacture "your finished work is broken".
 *   - Exit 3 is the repo's "cannot verify" convention and is reported as
 *     unverifiable, never as a failure.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { shallowFetchArgs } = require('./shallow-fetch-args.js');
const { runGitOrThrow } = require('./git-proc-guard.js');
// extractCheckPaths is the SAME path-token extraction isSafeCheckCommand's own
// SAFE_CHECK_FORMS matches on (CLAUDE.md §15 — one copy, reused here rather
// than a second regex over the command string).
const { isSafeCheckCommand, extractCheckPaths } = require('./check-paths.js');
const { wrapIfSandboxed, sandboxDenied } = require('./readonly-check-sandbox.js');
const { defaultDetail, tapDetail, checksEnv, cardCheckArgv, prepareCheckWorkdir, resolveDataRoot, readTsxRunTests, CHECK_TIMEOUT_MS } = require('./autonomous-checks.js');
const { envCauseOf, needsTsxRunner } = require('./check-env-cause.js');
const { refreshDataClone } = require('./data-clone-refresh.js');
const { writeOwner, removableTempCheckout, OWNER_FILE } = require('./acceptance-checkout-owner.js');
const { registerExitCleanup } = require('./temp-worktree.js');
const { acquireStorage } = require('./mac-storage-budget.js');
const ownedCheckouts = new Map();
const checkoutReservations = new WeakMap();
let cleanupRegistered = false;

function ownCheckout(co) {
  writeOwner(co.dir);
  ownedCheckouts.set(co.dir, co);
  if (!cleanupRegistered) {
    registerExitCleanup(() => {
      for (const checkout of ownedCheckouts.values()) removeCheckout(checkout);
    });
    cleanupRegistered = true;
  }
}

const DEFAULT_REPO = path.join(__dirname, '..', '..');
// Per-git-call ceiling. Generous enough for a cold fetch on a large repo,
// short enough that a synchronous caller can promise a bound.
const GIT_TIMEOUT_MS = 120000;
// A depth-1 clone of this repo took ~30s from a cloud session (BRO-4241).
const CLONE_TIMEOUT_MS = 300000;
// Backoff before re-trying a fetch whose lock another process holds (~26s
// worst case, then the standalone clone for an unpinned caller).
const LOCK_RETRY_DELAYS_MS = [3000, 8000, 15000];

// node_modules/gitignored-core-data live at the MAIN checkout, not a git
// WORKTREE (every code session in this repo runs from one, CLAUDE.md makes
// it mandatory) — `repo` below may be either. prepareCheckWorkdir()
// (autonomous-checks.js) resolves the real install root itself via
// resolveInstallRoot(), originally written HERE and promoted there so
// land-branch.js's callers hit the same fix instead of a second copy
// (BRO-3907, CLAUDE.md §15).

/**
 * One `git fetch origin main` in `repo`. Depth-bound the fetch when repo is a
 * SHALLOW clone (task #420/#466). This is reachable from shallow-checkout
 * workflows; there an unbounded fetch makes upload-pack send the whole
 * ~2.1 GB / 165k-commit repo instead of the delta. Anchor the window on the
 * local boundary commit so `worktree add origin/main` still resolves. A
 * complete clone (the owner's Mac, the usual case) gets no extra flags —
 * bounding it would truncate a full clone into a shallow one. Probed on EVERY
 * call: the lock holder a retry waited out may have been a `fetch --unshallow`
 * that turned this into a complete clone.
 */
function fetchMain(repo) {
  let isShallow = false;
  try {
    isShallow = execFileSync('git', ['rev-parse', '--is-shallow-repository'], { cwd: repo, encoding: 'utf8', timeout: GIT_TIMEOUT_MS }).trim() === 'true';
  } catch { /* fail open — treat as complete */ }
  let oldestCommitEpoch = 0;
  if (isShallow) {
    try {
      const sha = execFileSync('git', ['rev-list', 'HEAD'], { cwd: repo, encoding: 'utf8', timeout: GIT_TIMEOUT_MS }).trim().split('\n').pop();
      oldestCommitEpoch = Number(execFileSync('git', ['log', '-1', '--format=%ct', sha], { cwd: repo, encoding: 'utf8', timeout: GIT_TIMEOUT_MS }).trim());
    } catch { /* helper falls back to a bounded --deepen */ }
  }
  const depthArgs = shallowFetchArgs({ isShallow, oldestCommitEpoch });
  // unbounded-fetch-ok: depthArgs IS the bound; the lint can't evaluate a spread.
  // BRO-7458: runGitOrThrow kills the timed-out fetch's orphaned helpers.
  runGitOrThrow(['fetch', ...depthArgs, 'origin', 'main'], { cwd: repo, timeout: GIT_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'] });
}

/** git's "another process holds this lock" failure (shallow.lock, a ref lock). */
function isLockContention(err) {
  if (!err || err.signal) return false;
  return /Unable to create '[^']*\.lock': File exists/.test(`${err.stderr || ''} ${err.message || ''}`);
}

function sleepMs(ms) {
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * ONE disposable worktree per run: every card verifies against the same
 * origin/main, so N checkouts would be N copies of one tree.
 * @param {{repo?:string, prefix?:string, sha?:string|null}} o - `sha` pins the
 *   checkout to a caller-supplied commit instead of "origin/main at fetch
 *   time" (card #1433's merge-post-merge-test-gate.js needs the EXACT origin
 *   tip a specific merge pulled in, not whatever origin/main has drifted to
 *   by the time the gate runs — a later concurrent push landing a NEW,
 *   unfixed regression between those two moments must not read as
 *   "pre-existing").
 * @returns {{dir:string, wt:string, repo:string}}
 */
/**
 * BRO-8124: before making a checkout, reap dead-owner siblings of the same
 * prefix that a killed earlier caller leaked (SIGKILL, or a SIGTERM that hit
 * while this process sat blocked in spawnSync, skip registerExitCleanup).
 * Never throws; bounded to ~60s so a backlog cannot stall a close-time
 * caller (GC reaps the rest); TEMP_CHECKOUT_REAP_DISABLED=1 turns it off.
 */
function reapDeadSiblings(prefix) {
  try { require('./reap-temp-checkouts.js').reapTempCheckouts({ roots: [os.tmpdir()], prefix, deadOnly: true, budgetMs: 60000, measure: false }); } catch { /* best-effort */ }
}

// BRO-9646: a host-state check (scripts/check-mac-disk-free.js) run inside this
// checkout measures the disk AFTER the checkout took its own ~3.9 GiB, so a
// low-disk card at 42.1 GiB free read 38.3 against a 41 floor and could never
// close. Measure what the checkout itself holds and hand it to the child as
// BSC_CHECKOUT_FOOTPRINT_GIB. The credit is the SMALLER of (a) the free-space
// drop across provisioning, taken after the sibling reap, and (b) the checkout
// directory's own allocated size (du, symlinked node_modules not followed). (a)
// alone would credit whatever else wrote to the disk meanwhile (other jobs, the
// data-clone refresh); (b) alone would over-credit APFS clones. A delta, not an
// absolute reading, so a checkout reused for minutes cannot pass on stale space.
const CHECKOUT_FOOTPRINT_ENV = 'BSC_CHECKOUT_FOOTPRINT_GIB';
function tmpFreeGiB() {
  try { const s = fs.statfsSync(os.tmpdir()); return (s.bavail * s.bsize) / 1024 ** 3; } catch { return null; }
}
function duGiB(dir) {
  try {
    const kb = Number(execFileSync('du', ['-sk', dir], { encoding: 'utf8', timeout: 120000, stdio: ['ignore', 'pipe', 'ignore'] }).split(/\s/)[0]);
    return Number.isFinite(kb) ? kb / 1024 ** 2 : null;
  } catch { return null; }
}
/** Pure given its probes. null (no credit, strict check) when either reading is unavailable. */
function measureCheckoutFootprint(dir, freeBefore, { freeNow = tmpFreeGiB, du = duGiB } = {}) {
  const after = freeNow();
  if (!Number.isFinite(freeBefore) || !Number.isFinite(after)) return null;
  const size = du(dir);
  if (!Number.isFinite(size)) return null;
  return Math.max(0, Math.min(freeBefore - after, size));
}
function checkoutFootprintFor(cwd, registry = ownedCheckouts) {
  let real;
  try { real = fs.realpathSync(cwd); } catch { return null; }
  for (const co of registry.values()) {
    let wt;
    try { wt = fs.realpathSync(co.wt); } catch { continue; }
    if (wt === real) return Number.isFinite(co.footprintGiB) ? co.footprintGiB : null;
  }
  return null;
}

function makeFreshCheckout(options = {}) {
  const release = acquireStorage({ directory: os.tmpdir(), sizeGiB: 5, floorGiB: 15 });
  try {
    const checkout = provisionFreshCheckout(options);
    checkoutReservations.set(checkout, release);
    // Keep the actual returned object for exit cleanup and its reservation.
    ownedCheckouts.set(checkout.dir, checkout);
    return checkout;
  } catch (error) {
    release();
    throw error;
  }
}

function provisionFreshCheckout({ repo = DEFAULT_REPO, prefix = 'acceptance-check-', sha: pinnedSha = null, lockRetryDelaysMs = LOCK_RETRY_DELAYS_MS } = {}) {
  // Every git call here is TIME-BOXED. A synchronous caller (notion-brain's
  // close-time check) is holding a person or a sync sweep hostage while this
  // runs, and an unbounded `fetch`/`worktree add` can wait forever on a
  // contended lock or a stalled remote — a hang is worse than a failure,
  // because a failure fails OPEN and a hang does not (Codex ship-check P0).
  // A lock held by another fetch in the same clone (cloud board workers run
  // the Codex and Claude lanes side by side in one repo) is retried with
  // backoff; still locked after that, an unpinned caller gets the standalone
  // clone below instead of a refusal (BRO-4956).
  for (let attempt = 0; ; attempt++) {
    try {
      fetchMain(repo);
      break;
    } catch (err) {
      if (isLockContention(err) && attempt < lockRetryDelaysMs.length) { sleepMs(lockRetryDelaysMs[attempt]); continue; }
      // BRO-4241: cloud clones can't deepen (`fatal: error in object: unshallow
      // <sha>`), which made every VERIFY command unverifiable there. When the
      // caller only needs "origin/main now", clone its tip into a SEPARATE temp
      // repo. Never fall back to `fetch --depth=1` in `repo` itself: that
      // rewrites .git/shallow, orphans local main from origin/main and breaks
      // later rebases and ancestry checks (see shallow-fetch-args.js).
      if (!shouldCloneAfterFetchFailure(err, pinnedSha)) throw err;
      return makeStandaloneCheckout({ repo, prefix });
    }
  }
  // Pin to the SHA we just fetched, not the moving ref: between this fetch and
  // the worktree add, a parallel session's push can advance origin/main, and
  // the card would then be judged against a commit that landed after it
  // (Codex ship-check P1). The pinned sha is returned so callers can report it.
  // A caller-supplied `pinnedSha` skips the rev-parse entirely and checks out
  // that exact commit instead — the fetch above still runs first so the sha
  // is guaranteed reachable even if it only just landed on origin.
  const sha = pinnedSha || execFileSync('git', ['rev-parse', 'origin/main'], { cwd: repo, timeout: GIT_TIMEOUT_MS, encoding: 'utf8' }).trim();
  reapDeadSiblings(prefix);
  const freeBefore = tmpFreeGiB();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const wt = path.join(dir, 'main');
  let dataClone = { status: 'skipped' };
  try {
    ownCheckout({ dir, wt, repo, sha });
    execFileSync('git', ['worktree', 'add', '--detach', wt, sha], { cwd: repo, timeout: GIT_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'] });
    // BRO-4830: refresh the data clone BEFORE it is copied (once per process).
    dataClone = refreshDataClone(resolveDataRoot(repo));
    // prepareCheckWorkdir resolves the real install root itself now (BRO-3907)
    // — `repo` may be a node_modules-less worktree, same gap this file's
    // resolveInstallRoot() originally closed only for its own caller.
    prepareCheckWorkdir(wt, repo);
  } catch (err) {
    // Clean up our OWN tempdir before rethrowing. The caller's `finally` can
    // only remove a checkout it was handed, and it was never handed this one —
    // so without this, every failed `worktree add` (a lock contended by another
    // session, a full disk) leaks a directory. Once per night was tolerable;
    // once per card close is not (ship-check finding).
    removeCheckout({ dir, wt, repo, sha });
    throw err;
  }
  // prepareCheckWorkdir is best-effort by design (it swallows link failures),
  // so a checkout can come back without node_modules. Running `node --test` or
  // `npx tsc` there fails on the ENVIRONMENT, exit 1, indistinguishable from a
  // real assertion failure — which at close time refuses an innocent card
  // (Codex ship-check P1). Report the state instead of hiding it; runVerify
  // downgrades to unverifiable.
  // node_modules only. prepareCheckWorkdir also copies core data and swallows
  // ITS failures, so a checkout can be prepared:true and still be missing a
  // data file a command needs — that residual case still reads as FAIL
  // (Codex, second pass). node_modules is the one that breaks EVERY command.
  // BRO-4830: a stale-but-dirty/diverged data clone was copied above; its
  // results would measure old data, not the card, so report unprepared.
  const prepared = fs.existsSync(path.join(wt, 'node_modules')) && dataClone.status !== 'unsafe';
  return { dir, wt, repo, sha, prepared, unpreparedReason: unpreparedReason(wt, dataClone), dataClone, footprintGiB: measureCheckoutFootprint(dir, freeBefore) };
}

/**
 * BRO-4241: fall back to a standalone clone for the shallow-clone "can't
 * deepen" failure, and (BRO-4956) for a lock another fetch in the same clone
 * still holds after makeFreshCheckout's backoff. A timeout or an offline host
 * keeps failing fast as before: a 5-minute clone on every ordinary fetch
 * hiccup would stall synchronous close-time callers (Codex-style review
 * finding).
 * Never when the caller pinned a sha (the merge-gate baseline needs that
 * exact commit, which a depth-1 clone of main may not contain).
 */
function shouldCloneAfterFetchFailure(err, pinnedSha) {
  if (pinnedSha) return false;
  if (!err || err.signal) return false; // killed by our own timeout
  const text = `${err.stderr || ''} ${err.message || ''}`;
  return /unshallow|error in object/i.test(text) || isLockContention(err);
}

/**
 * Depth-1 clone of origin/main into its own temp repo (BRO-4241). Used only
 * when the in-repo fetch fails; the caller's repo and object store are never
 * touched. Same return shape as makeFreshCheckout plus `standalone: true`,
 * which tells removeCheckout to delete the directory instead of a worktree.
 */
function makeStandaloneCheckout({ repo = DEFAULT_REPO, prefix = 'acceptance-check-' } = {}) {
  const url = execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: repo, encoding: 'utf8', timeout: GIT_TIMEOUT_MS }).trim();
  reapDeadSiblings(prefix);
  const freeBefore = tmpFreeGiB();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const wt = path.join(dir, 'main');
  let dataClone = { status: 'skipped' };
  try {
    ownCheckout({ dir, wt, repo, standalone: true });
    runGitOrThrow(['clone', '--quiet', '--depth', '1', '--single-branch', '-b', 'main', url, wt], { timeout: CLONE_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'] });
    dataClone = refreshDataClone(resolveDataRoot(repo));
    prepareCheckWorkdir(wt, repo);
  } catch (err) {
    removeCheckout({ dir, wt, repo, standalone: true });
    throw err;
  }
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: wt, encoding: 'utf8', timeout: GIT_TIMEOUT_MS }).trim();
  const prepared = fs.existsSync(path.join(wt, 'node_modules')) && dataClone.status !== 'unsafe';
  return { dir, wt, repo, sha, prepared, unpreparedReason: unpreparedReason(wt, dataClone), dataClone, standalone: true, footprintGiB: measureCheckoutFootprint(dir, freeBefore) };
}

/**
 * BRO-5332: why a checkout is unprepared, for runVerify's refusal text (it
 * used to be one generic sentence, so a dirty data clone hid for hours).
 */
function unpreparedReason(wt, dataClone) {
  const reasons = [];
  if (!fs.existsSync(path.join(wt, 'node_modules'))) reasons.push('no node_modules in the checkout');
  if (dataClone && dataClone.status === 'unsafe') reasons.push(dataClone.detail);
  return reasons.length ? reasons.join('; ') : null;
}

/**
 * Preserve a checkout when it is busy, holds .env/review-texts work, is
 * locked, has a file open, or contains new commits. Dirt the checks wrote does
 * NOT preserve it (BRO-8124: a fixture row in the tracked stage-latency.jsonl
 * kept every land-floor baseline, 2.3GB each); the rule is shared with the
 * reaper via removableTempCheckout.
 */
function removeCheckout(co) {
  if (!co) return;
  const repo = co.repo || DEFAULT_REPO;
  try {
    if (fs.existsSync(co.wt)) {
      const ok = removableTempCheckout(co.wt, { sha: co.sha || null, standalone: Boolean(co.standalone) });
      if (!ok.ok) { console.error(`[acceptance-checkout] retained ${co.dir}: ${ok.reason}`); return false; }
      // --force discards the dirt, so first prove nothing holds a file under
      // it (a stray test grandchild with another cwd escapes checkoutInUse).
      const { openPathSnapshot, hasOpenPathUnder } = require('./reap-temp-checkouts.js');
      const snap = openPathSnapshot({ excludePid: process.pid }); // our own fds/cwd are not a reason to keep it
      if (hasOpenPathUnder(snap, fs.realpathSync(co.dir))) { console.error(`[acceptance-checkout] retained ${co.dir}: a process holds a file under it${snap === null ? ' (lsof failed)' : ''}`); return false; }
      if (co.standalone) {
        fs.rmSync(co.wt, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      } else {
        const forces = ok.force === 2 ? ['-f', '-f'] : ['--force'];
        execFileSync('git', ['worktree', 'remove', ...forces, co.wt], { cwd: repo, timeout: GIT_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'] });
      }
    }
    fs.rmSync(path.join(co.dir, OWNER_FILE), { force: true });
    fs.rmdirSync(co.dir);
    ownedCheckouts.delete(co.dir);
    return true;
  } catch (error) {
    console.error(`[acceptance-checkout] retained ${co.dir}: ${error.message}`);
    return false;
  } finally {
    const release = checkoutReservations.get(co);
    if (release) {
      checkoutReservations.delete(co);
      release();
    }
  }
}

// node --test prints a summary line `# pass N` (TAP, the default when piped)
// or `ℹ pass N` (spec). True only when that line says 0; no summary line at
// all (an unusual reporter) stays a pass, so this never fails a real check.
const PASS_SUMMARY_RE = /^(?:#|ℹ)\s*pass\s+(\d+)\s*$/gm;
function zeroPassingTests(output) {
  const counts = [...String(output || '').matchAll(PASS_SUMMARY_RE)].map((m) => Number(m[1]));
  return counts.length > 0 && counts[counts.length - 1] === 0;
}

// A failed test in `node --test` output: TAP `not ok` or the spec reporter's cross. TODO tests never fail a run.
const FAILED_TEST_LINE_RE = /^\s*(?:not ok\b|✖ )(?!.*# TODO\b)/m;

/**
 * Run one card's acceptance command in `cwd`.
 * @param {string} cwd - the fresh checkout (or any directory, for tests)
 * @param {string} cmd - the card's safe-form command, UNTRUSTED
 * @param {{attempts?:number, timeoutMs?:number, footprintGiB?:number|null}} o - footprintGiB defaults to
 *   the measured size of the makeFreshCheckout checkout at `cwd` (BRO-9646), null elsewhere
 * @returns {{status:'pass'|'fail'|'unverifiable', detail:string|null, envCause?:string, missingPath?:boolean}}
 */
function runVerify(cwd, cmd, { attempts = 2, timeoutMs = CHECK_TIMEOUT_MS, prepared = true, unpreparedReason = null, footprintGiB = checkoutFootprintFor(cwd) } = {}) {
  const argv = cardCheckArgv(cmd, isSafeCheckCommand);
  if (!argv) return { status: 'unverifiable', detail: `command failed safe-form re-validation at run time: ${String(cmd).slice(0, 120)}` };
  if (!prepared) {
    const why = unpreparedReason || 'no node_modules, or the local data clone is stale and dirty/diverged';
    return { status: 'unverifiable', detail: `checkout not prepared (${why}) — any result would measure the environment, not the card` };
  }
  // BRO-3446: a card's acceptance command can name a path that was never
  // created — a --allow-phantom-path dispatch guess, or a stale reference to
  // a file since renamed/deleted — and isSafeCheckCommand only validates
  // SHAPE, never existence. Running it anyway makes node exit non-zero on a
  // missing module and this function would report `fail`, which reads as
  // "the fix broke" when the true state is "the evidence was never there".
  // Same fail-open posture this function already takes for a timeout kill and
  // for exit 3: the absence of evidence is not evidence of failure.
  //
  // `missingPath: true` is carried on the result (Codex adversarial finding):
  // close-time-verify.js's decideClose() used to detect this exact case a
  // different way — by pattern-matching "could not find" in a FAIL detail,
  // AFTER actually running the command — to REFUSE the close with "merge the
  // branch first" guidance (a close attempted before the branch merged, so
  // the card's own test exists only in its worktree, is not a broken test).
  // This guard now intercepts before the command ever runs, so that FAIL
  // never happens and the regex-based detection would go dead, silently
  // ALLOWING a close it used to correctly refuse. The flag lets that caller
  // keep refusing on this specific cause without this module needing to know
  // close-time-verify.js exists.
  const missing = extractCheckPaths(cmd).filter(p => !fs.existsSync(path.join(cwd, p)));
  if (missing.length) {
    return {
      status: 'unverifiable',
      detail: `acceptance command names a path absent from this checkout, not evidence the fix broke: ${missing.join(', ')}`,
      missingPath: true,
    };
  }
  // BRO-7138: a test CI runs under `npx tsx --test` (the tsx manifests) fails
  // under plain node on its first .ts import, every time, whatever the fix's
  // state (BRO-5814, BRO-6595: ERR_MODULE_NOT_FOUND on src/lib/seo). Run it
  // the way CI does. The card's own command string is unchanged.
  const tsxTests = readTsxRunTests(cwd);
  const tsxArgv = needsTsxRunner(argv, tsxTests) ? ['npx', 'tsx', ...argv.slice(1)] : argv;
  // BRO-8548: a generic read-only checker runs under the sandbox (no write, no network, read-only git); fail closed if it cannot.
  const wrapped = wrapIfSandboxed(cmd, tsxArgv);
  if (!wrapped.argv) return { status: 'unverifiable', detail: wrapped.error };
  const runArgv = wrapped.argv;
  const env = checksEnv();
  if (Number.isFinite(footprintGiB)) env[CHECKOUT_FOOTPRINT_ENV] = footprintGiB.toFixed(2);
  const maxAttempts = Math.max(1, attempts);
  let last = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const out = execFileSync(runArgv[0], runArgv.slice(1), { cwd, stdio: ['ignore', 'pipe', 'pipe'], timeout: timeoutMs, encoding: 'utf8', env });
      // BRO-4523: a test file whose tests all skip (a missing env var, a
      // guard on CI) exits 0 having proven nothing. Counting that as pass let
      // the done-evidence audit call a card STUCK and the Done gate accept it.
      if (argv.includes('--test') && zeroPassingTests(out)) {
        return { status: 'unverifiable', detail: 'ran no passing tests (all skipped or none ran)' };
      }
      return { status: 'pass', detail: attempt > 1 ? 'passed on retry (first run flaked)' : null };
    } catch (err) {
      // Exit 3 is the repo convention for "cannot verify" (infrastructure
      // missing/stale — e.g. check-health-row-absent.js with a stale
      // snapshot). Reporting it as FAIL would claim finished work broke when
      // the evidence merely wasn't available (Codex finding, 2026-08-02).
      // BRO-8548: the sandbox refused a write/spawn/network call. That is "this check needs more than read access", not a verdict.
      if (wrapped.sandboxed && sandboxDenied(`${err.stderr || ''}${err.stdout || ''}`, err.status)) {
        return { status: 'unverifiable', detail: `the check is not read-only (sandbox denied it): ${String(err.stderr || err.stdout || '').split('\n').find(l => sandboxDenied(l)) || 'a refused call was swallowed by the check (exit 97)'}`.slice(0, 300) };
      }
      if (err.status === 3) {
        return { status: 'unverifiable', detail: `check exited 3 (cannot verify — evidence unavailable): ${String(err.stderr || err.stdout || '').slice(0, 200)}` };
      }
      // A timeout kill (SIGTERM, no exit status) is infrastructure, not a
      // verdict: at close time it would refuse a card because the machine was
      // busy. Report it as unverifiable so every caller fails OPEN.
      // (Behaviour change vs the recheck's pre-extraction copy, which counted a
      // timeout as a FAIL and fed it to shouldExitShadow. A timeout is the
      // absence of an answer, not a failing answer, in both callers.)
      // BRO-8773: `node --test` traps SIGTERM and exits 1 by itself, so its
      // timeout has a status and no signal; only err.code says so. A test that
      // failed before the kill, or on an earlier attempt, is still a real fail.
      // Limit: with several files node holds a later file's output until the
      // earlier ones end, so a failure behind a hanging file reads as no
      // verdict. That row says timeout, so the recheck still shows it as one.
      if ((err.code === 'ETIMEDOUT' || (err.signal && err.status == null)) && !(argv.includes('--test') && FAILED_TEST_LINE_RE.test(String(err.stdout || '')))) {
        if (last !== null) break;
        return { status: 'unverifiable', detail: `check killed by ${err.signal || 'SIGTERM'} after ${timeoutMs}ms (timeout — no verdict)` };
      }
      // The command never STARTED (binary missing, bad interpreter, permission
      // denied). Node reports these as spawn errors with no exit status. That
      // is not evidence the work is broken, and a close-time caller that read
      // it as FAIL would refuse a card over a typo in its own verify string
      // (ship-check finding — it violated this module's fail-open contract).
      if (err.status == null && err.code && err.code !== 'ETIMEDOUT') {
        return { status: 'unverifiable', detail: `command could not be started (${err.code}): ${runArgv[0]}` };
      }
      last = (argv.includes('--test') ? tapDetail : defaultDetail)(err);
    }
  }
  // BRO-7138: the check ran and failed, but on something the check machine
  // withholds by design (a token checksEnv strips, the private review texts,
  // a gitignored generated file). That fails every night whatever the fix's
  // state, so it is the absence of a verdict, like exit 3 above. `envCause`
  // names it so the recheck can say so and hand the VERIFY back for a rewrite.
  // runArgv, not the command as written: once a tsx-manifest test runs under
  // tsx, a missing module there is a REAL failure and must stay one.
  const cause = envCauseOf(last, { argv: runArgv, tsxTests });
  if (cause) return { status: 'unverifiable', detail: `could not run here (${cause.key}): ${String(last || '')}`, envCause: cause.key };
  return { status: 'fail', detail: last };
}

module.exports = { CHECKOUT_FOOTPRINT_ENV, measureCheckoutFootprint, checkoutFootprintFor, makeFreshCheckout, removeCheckout, runVerify, zeroPassingTests, shouldCloneAfterFetchFailure, isLockContention, DEFAULT_REPO, CHECK_TIMEOUT_MS };
