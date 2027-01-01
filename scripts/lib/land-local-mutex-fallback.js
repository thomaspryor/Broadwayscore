'use strict';
/**
 * BRO-10038: what land-local-check.js still runs when its wait for the container mutex expires.
 * Live-data tracing, lint of changed src/ files (land.yml's `npm run lint` is `eslint src`) and related tests
 * via land-fast-tests.js, which re-runs red files on the base so old failures are not counted.
 * Exit 1 only for a confirmed failure; everything else stays 4 (skipped: land.yml is the only check).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const CAP_MS = 4 * 60_000;
const MIN_MS = 60_000;
const RESERVE_MS = 30_000; // room to report before the CLI's 25 minute supervisor kills us
const LINTABLE = /^src\/.*\.(js|jsx|mjs|cjs|ts|tsx)$/;
const REPO_AUDIT = /^[\w-]+: (?:scripts|tests)\/(?:[\w./-]*\/)?audit-[^/:]*\.test\.(?:mjs|ts)::/;
const LOCK = path.join(os.tmpdir(), 'land-local-mutex-fallback.lock');

const fallbackBudgetMs = (totalMs, usedMs) => Math.min(CAP_MS, totalMs - usedMs - RESERVE_MS);

function parseJson(stdout) {
  const at = String(stdout || '').search(/^\{/m);
  if (at < 0) return null;
  try { return JSON.parse(stdout.slice(at)); } catch { return null; }
}

function runMutexFallback({ root, base, head, env, budgetMs, spawn = spawnSync, exists = (f) => fs.existsSync(path.join(root, f)), lock = require('./file-lock.js').tryAcquireFileLock, lockPath = LOCK, log = (m) => console.log(m) }) {
  if (!(budgetMs >= MIN_MS)) { log('land-local-check: no time left for the live-data, lint and related-test fallback'); return 4; }
  const release = lock(lockPath);
  if (!release) { log('land-local-check: another waiting check is already running the fallback; not adding load'); return 4; }
  const deadline = Date.now() + budgetMs;
  const left = () => Math.max(1, Math.floor(deadline - Date.now())); // spawnSync throws on a fraction
  const sh = (cmd, args, timeout, childEnv = env) => spawn(cmd, args, { cwd: root, env: childEnv, encoding: 'utf8', timeout, maxBuffer: 16 * 1024 * 1024 });
  try {
    let failed = false;
    // BRO-10349: related tests do not enforce the live-data rule. Let the existing
    // checker select changed node/tsx tests, with time left for lint and both test runs.
    const laneMs = Math.min(60_000, Math.floor(left() / 3));
    const lane = sh(process.execPath, ['scripts/live-data-lane.js', '--verify-changed', '--refuse-undeclared', `--base=${base}`], laneMs, {
      ...env, LIVE_DATA_LANE_TRACE_TIMEOUT_MS: String(Math.floor((laneMs - 5_000) / 2)),
    });
    const laneOut = String(lane.stdout || '');
    // An exit 1 without a diagnostic can be a missing script or loader crash.
    if (lane.status === 1 && /^::error::/m.test(laneOut)) {
      failed = true;
      log(`land-local-check: fallback LIVE DATA FAILED\n${laneOut}`);
    } else {
      const clean = lane.status === 0 && !laneOut.includes('NOT VERIFIED locally');
      log(`land-local-check: fallback live-data: ${clean ? 'no undeclared live tests' : 'inconclusive'}\n${laneOut}${lane.stderr || ''}`);
    }
    const diff = sh('git', ['diff', '--name-only', '--diff-filter=d', base, head], 30_000);
    const lintable = diff.status === 0 ? diff.stdout.split('\n').filter((f) => LINTABLE.test(f) && exists(f)) : []; // a file gone since `head` would void the whole lint
    if (lintable.length) {
      const l = sh(process.execPath, ['node_modules/eslint/bin/eslint.js', ...lintable], Math.min(90_000, left()));
      if (l.status === 1) { failed = true; log(`land-local-check: fallback LINT FAILED\n${l.stdout}`); }
      else log(`land-local-check: fallback lint of ${lintable.length} changed src file(s): ${l.status === 0 ? 'clean' : 'inconclusive'}`);
    }
    const tests = () => {
      const phase = Math.floor(left() / 2);
      if (phase < 20_000) return { status: null };
      const r = sh(process.execPath, ['scripts/lib/land-fast-tests.js', 'run', '--base', base, '--tip', head, '--json', '--all-direct', '--timeout-ms', String(phase)], left());
      return { status: r.status, out: parseJson(r.stdout) };
    };
    const first = tests();
    const names = (t) => (t.out?.newFailures || []).map((f) => `${f.gate}: ${f.file}::${f.name}`);
    let red = first.status === 1 ? names(first) : [];
    if (red.length) {
      // Outside the mutex the machine is loaded, so a failure must repeat to count.
      const again = tests();
      if (again.status === 0) { red = []; log('land-local-check: fallback test failures did not repeat (load flake)'); }
      else if (again.status === 1) {
        // A gate that did not finish the repeat says nothing about its repo audits.
        const second = new Set(names(again));
        const why = `; ${again.out?.reason || ''}`;
        red = red.filter((n) => second.has(n) || (REPO_AUDIT.test(n) && why.includes(`; ${n.split(':')[0]} `)));
      }
      else {
        // BRO-10395: a repo audit reads committed files, so load does not explain it. It stays blocking.
        const unrepeated = red.filter((n) => !REPO_AUDIT.test(n));
        if (unrepeated.length) log(`land-local-check: fallback could not repeat these, not counted: ${unrepeated.join('; ')}`);
        red = red.filter((n) => REPO_AUDIT.test(n));
      }
      if (red.length) failed = true;
    }
    if (red.length) log(`land-local-check: fallback TESTS FAILED\n  ${red.join('\n  ')}`);
    else log(`land-local-check: fallback related tests: ${first.status === 0 ? 'no new failures' : first.status === 1 && names(first).length ? 'no confirmed new failures' : 'inconclusive'}`);
    return failed ? 1 : 4;
  } finally { release(); }
}

module.exports = { runMutexFallback, fallbackBudgetMs };
