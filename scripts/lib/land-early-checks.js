'use strict';

// BRO-9957. Advisory only. These files scan source without writing, starting
// other processes or needing live data. Never accept file names from a diff.
const { spawnSync } = require('node:child_process');
const { lstatSync, mkdirSync, readdirSync, realpathSync } = require('node:fs');
const { dirname, join } = require('node:path');
const { tmpdir } = require('node:os');
const { tryAcquireFileLock } = require('./file-lock');
const AUDITS = [
  ['tests/unit/guidance-refs.test.mjs', 3],
  ['tests/unit/tmp-git-repo-teardown-retries.test.mjs', 9],
  ['scripts/audit-venue-write-guard.test.mjs', 36],
  // BRO-10037. Git layout fixtures run separately in the normal test suite.
  ['tests/unit/audit-workflow-hygiene-sparse-deps.test.mjs', 9],
  ['tests/unit/person-holds-guard.test.mjs', 6],
];
const EARLY_BUDGET_MS = 12_000;
const ROOT = join(__dirname, '..', '..');

// A child exiting 1 can be a loader crash. Only diagnose a test failure
// when the runner finished the file and the counters agree with its exit.
// Prefer no diagnosis on unexpected stderr, including a Node warning.
function classify(result, minimum) {
  if (!result || result.signal || result.error || result.stderr || typeof result.stdout !== 'string') return 'inconclusive';
  const text = result.stdout.replace(/\r\n/g, '\n').trimEnd();
  if (!text.startsWith('TAP version 13\n') || text.match(/^# tests /gm)?.length !== 1) return 'inconclusive';
  const summary = /\n1\.\.[1-9]\d*\n# tests (\d+)\n# suites (\d+)\n# pass (\d+)\n# fail (\d+)\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms \d+(?:\.\d+)?$/.exec(text);
  if (!summary) return 'inconclusive';
  const [total, suites, pass, fail] = summary.slice(1).map(Number);
  if (total < minimum || pass + fail !== total) return 'inconclusive';
  if (text.match(/^ *(?:not )?ok \d+ - /gm)?.length !== total + suites) return 'inconclusive';
  if (result.status === 0 && fail === 0) return 'passed';
  return result.status === 1 && fail > 0 ? 'failed' : 'inconclusive';
}

// Keep abandoned lock recovery inside a private directory. Never follow a
// pre-existing link, special file or another user's path during recovery.
function advisoryLock(lock) {
  const uid = process.getuid();
  if (!lock) {
    const temp = realpathSync(tmpdir());
    const st = lstatSync(temp);
    if ((st.uid !== uid && st.uid !== 0) || ((st.mode & 0o022) && !(st.mode & 0o1000))) return;
    const dir = join(temp, 'bsc-land-early-' + uid);
    try { mkdirSync(dir, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    lock = join(dir, 'scan.lock');
  }
  const dir = lstatSync(dirname(lock));
  if (!dir.isDirectory() || dir.uid !== uid || (dir.mode & 0o077)) return;
  const regular = file => {
    const st = lstatSync(file, { throwIfNoEntry: false });
    return !st || (st.isFile() && st.uid === uid && st.nlink === 1 && st.size <= 256);
  };
  if (!regular(lock)) return;
  const gate = lock + '.steal-gate';
  const st = lstatSync(gate, { throwIfNoEntry: false });
  if (st && (!st.isDirectory() || st.uid !== uid || !readdirSync(gate).every(name => regular(join(gate, name))))) return;
  // A new file can still be empty while the owner writes its PID.
  return tryAcquireFileLock(lock, { staleMs: 60_000 });
}

// Allow only one optional scan across local worktrees. Never take, release
// or wait on the gauntlet lock. A busy scanner has no verdict on this tree.
function runEarlyChecks({ spawn = spawnSync, log = console.log, lock } = {}) {
  const deadline = performance.now() + EARLY_BUDGET_MS;
  let release;
  try { release = advisoryLock(lock); } catch { /* unavailable, no diagnosis */ }
  if (release === null) {
    log('Advisory scans busy in another session. No result here.');
    return 'busy';
  }
  if (!release) {
    log('Advisory lock unavailable. No result here.');
    return 'inconclusive';
  }
  let overall = 'passed';
  try {
    for (const [file, minimum] of AUDITS) {
      let result = 'inconclusive';
      const timeout = Math.floor(deadline - performance.now());
      if (timeout > 0) {
        try {
          // Node >=22.12. Keep each test in one killable process. Allow
          // reads from this checkout and its (possibly linked) dependencies.
          result = classify(spawn(process.execPath, [
            '--permission', '--allow-fs-read=' + ROOT,
            '--allow-fs-read=' + realpathSync(join(ROOT, 'node_modules')),
            '--max-old-space-size=256', '--test', '--experimental-test-isolation=none', '--test-reporter=tap', file,
          ], {
            cwd: ROOT, encoding: 'utf8', env: { LANG: 'C' },
            maxBuffer: 256 * 1024, killSignal: 'SIGKILL', timeout, stdio: ['ignore', 'pipe', 'pipe'],
          }), minimum);
        } catch { /* failed launch, no diagnosis */ }
      }
      log('Advisory scan ' + result + ': ' + file);
      if (result === 'failed') overall = 'failed';
      else if (result === 'inconclusive' && overall === 'passed') overall = 'inconclusive';
    }
  } finally { release(); }
  log('These scans cannot authorize a release. Run the usual checks.');
  return overall;
}

module.exports = { classify, runEarlyChecks, EARLY_BUDGET_MS };
if (require.main === module) {
  const verdict = runEarlyChecks();
  process.exitCode = verdict === 'passed' ? 0 : verdict === 'failed' ? 1 : 2;
}
