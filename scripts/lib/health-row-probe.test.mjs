// LIVE-DATA-LANE: reads data/shows.json (untracked core data); data/commercial.json (untracked core data); data/grosses.json (untracked core data); +3 more. Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

// task #1662: check-health-row-absent.js's non-live path used to be tested
// by backing up, mutating, and restoring the real, tracked
// data/audit/health-digest-snapshot.json in place — racing ~20 parallel
// sessions + CI that write it on their own cadence (same anti-pattern fixed
// for shows.json/diary-shows.json in b4d6c619317/8bf5f00eb08). Point it at a
// throwaway mkdtemp path via HEALTH_SNAPSHOT_OVERRIDE instead, set BEFORE the
// require() below so the module's top-level SNAPSHOT const picks it up. Only
// one test in this file (line ~135, non-live) ever reads/writes this path —
// every other checkMain() call here passes --live and never touches it.
const SNAPSHOT_FIXTURE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'health-row-probe-test-'));
process.env.HEALTH_SNAPSHOT_OVERRIDE = path.join(SNAPSHOT_FIXTURE_DIR, 'health-digest-snapshot.json');
process.on('exit', () => { try { fs.rmSync(SNAPSHOT_FIXTURE_DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch (_) { /* best-effort */ } });

const { probeHealthRowLive } = require('./health-row-probe.js');
const { isSafeCheckCommand } = require('./autonomous-triage-core.js');
const { main: checkMain } = require('../check-health-row-absent.js');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HEALTH_CHECK_PATH = require.resolve('../health-check.js');
const SNAPSHOT_PATH = path.join(SNAPSHOT_FIXTURE_DIR, 'health-digest-snapshot.json');
const DISPATCH_STATE_PATH = path.join(__dirname, '..', '..', 'data', 'audit', 'dispatch-outcome-digest-state.json');

function b64url(s) {
  return Buffer.from(s, 'utf8').toString('base64url');
}

// probeHealthRowLive requires('../health-check.js') fresh on every call (not
// cached at health-row-probe.js's own module load), so installing a fake
// module in require.cache under health-check.js's resolved path reliably
// intercepts it — a deterministic, hermetic way to control what "live"
// results look like without depending on this machine's real credentials,
// local data files, or network access.
async function withStubbedCoreResults(results, fn) {
  const original = require.cache[HEALTH_CHECK_PATH];
  require.cache[HEALTH_CHECK_PATH] = {
    id: HEALTH_CHECK_PATH,
    filename: HEALTH_CHECK_PATH,
    loaded: true,
    exports: { computeCoreHealthResults: async () => results },
  };
  try {
    return await fn();
  } finally {
    if (original) require.cache[HEALTH_CHECK_PATH] = original;
    else delete require.cache[HEALTH_CHECK_PATH];
  }
}

// BRO-10402: everything under data/ that git does not track (review texts,
// aggregator archive, core data copies). Listed before any mock is installed.
const REPO_ROOT = path.join(__dirname, '..', '..');
const untrackedData = require('node:child_process')
  .execFileSync('git', ['ls-files', '--others', '--directory', '-z', 'data'], { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  .split('\0').filter(Boolean)
  .map((entry) => path.join(REPO_ROOT, entry))
  // A symlinked directory (worktree setup links data/review-texts) is listed
  // without a trailing separator, so match every entry as a prefix too.
  .map((entry) => entry.replace(/[/\\]+$/, ''))
  // The dispatch ledger stays visible: it is small, and without it
  // checkDispatchOutcomes returns before its dryRun-guarded state write.
  .filter((entry) => path.basename(entry) !== 'dispatch-ledger.jsonl');
const isUntrackedData = (file) => typeof file === 'string'
  && untrackedData.some((entry) => file === entry || file.startsWith(entry + path.sep));

// BRO-4654: the two tests below run the REAL computeCoreHealthResults, whose
// cron/secrets/push-verify/main-red-streak checks shell out to `gh api` ~30
// times whenever GH_TOKEN is set. The land gauntlet runs unit tests twice per
// land run with GH_TOKEN=GITHUB_TOKEN, so this file alone spent ~60 calls of
// the shared 1,000/hour quota per land. Stub the gh transport (cachedShell)
// and report low headroom so the optional fan-outs skip; the checks still run
// their real parse and fs code paths against the empty payloads.
const ghApiCache = require('./gh-api-cache.js');
const UNLANDED_PATH = require.resolve('./headless-unlanded-detection.js');
async function withOfflineGh(fn) {
  const shellCalls = [];
  const shell = mock.method(ghApiCache, 'cachedShell', (key) => { shellCalls.push(key); return '[]'; });
  const headroom = mock.method(ghApiCache, 'hasLowHeadroom', () => true);
  const fetchCalls = [];
  const fetch = mock.method(ghApiCache, 'cachedFetch', async (key) => { fetchCalls.push(key); return []; });
  // BRO-7402: offline means Linear too. linear-client reads LINEAR_API_KEY from .env itself, so on a machine with a
  // key the core checks called the live API and, on a 429, slept 60s per retry; that timed out the merge script's
  // post-merge test floor. Every Linear request now gets an immediate non-retryable 400.
  const linearCalls = [];
  const unexpectedFetches = [];
  const fetchMock = mock.method(globalThis, 'fetch', async (url) => {
    if (String(url).includes('linear.app')) {
      linearCalls.push(String(url));
      return new Response(JSON.stringify({ errors: [{ message: 'offline test: Linear disabled' }] }), { status: 400, headers: { 'content-type': 'application/json' } });
    }
    unexpectedFetches.push(String(url));
    throw new Error('Unexpected network request in offline probe test');
  });
  // Avoid synchronous child audits and CLI network calls in this unit test.
  const childProcess = require('node:child_process');
  const childMocks = ['execSync', 'execFileSync', 'spawnSync'].map((method) =>
    mock.method(childProcess, method, () => { throw new Error('Subprocess disabled in offline probe test'); }));
  // Auditing the local data (review texts, archives, core data) took this file
  // past the land gate's per-test timeout in data-filled cloud checkouts
  // (BRO-10402). These tests exercise the probe's write protection, not audit
  // correctness, so untracked data reads as absent, the same as in a fresh worktree.
  const existsSync = fs.existsSync;
  const existsMock = mock.method(fs, 'existsSync', (file) => !isUntrackedData(file) && existsSync(file));
  const readMocks = ['readFileSync', 'readdirSync', 'statSync'].map((method) => {
    const real = fs[method];
    return mock.method(fs, method, (file, ...rest) => {
      if (isUntrackedData(file)) {
        throw Object.assign(new Error(`ENOENT: hidden in offline probe test: ${file}`), { code: 'ENOENT' });
      }
      return real(file, ...rest);
    });
  });
  // These destructure child_process at load, so load them fresh under the mocks.
  // headless-unlanded-detection.js matters (BRO-10402): its real `git cat-file` on
  // a partial cloud clone downloads missing commits one at a time for minutes.
  delete require.cache[HEALTH_CHECK_PATH];
  delete require.cache[UNLANDED_PATH];
  try {
    const result = await fn();
    assert.deepEqual(fetchCalls, [], 'probe attempted a cached network fetch');
    assert.deepEqual(unexpectedFetches, [], 'probe attempted an unexpected network fetch');
    return { result, shellCalls, fetchCalls, linearCalls };
  } finally {
    existsMock.mock.restore();
    for (const readMock of readMocks) readMock.mock.restore();
    for (const childMock of childMocks) childMock.mock.restore();
    fetchMock.mock.restore();
    fetch.mock.restore();
    shell.mock.restore();
    headroom.mock.restore();
    delete require.cache[HEALTH_CHECK_PATH];
    delete require.cache[UNLANDED_PATH];
  }
}

test('offline probe harness rejects unexpected network requests', async () => {
  await assert.rejects(withOfflineGh(async () => {
    await globalThis.fetch('https://example.invalid').catch(() => {});
  }), /unexpected network fetch/);
  await assert.rejects(withOfflineGh(() => ghApiCache.cachedFetch('unexpected')), /cached network fetch/);
});

test('probeHealthRowLive: row present with status pass -> verdict absent (fixed)', async () => {
  const out = await withStubbedCoreResults(
    [{ name: 'Probe test: fixture row', status: 'pass', message: 'ok now' }],
    () => probeHealthRowLive('Probe test: fixture row'),
  );
  assert.equal(out.verdict, 'absent');
  assert.equal(out.matched.status, 'pass');
});

test('BRO-7276: legacy stuck commands cannot pass a blind snapshot; live requires observed sources', async () => {
  const { stuckPipelineRow } = require('./overnight-digest.js');
  const row = 'Stuck pipeline items';
  for (const args of [['--row', row], ['--row-b64', b64url(row)]]) {
    assert.equal(await checkMain(['node', 'check', ...args]), 3);
  }
  for (const [macSourcesPresent, exit] of [[false, 3], [true, 0]]) {
    await withStubbedCoreResults([stuckPipelineRow({ macSourcesPresent })], async () => {
      assert.equal(await checkMain(['node', 'check', '--row-b64', b64url(row), '--live']), exit);
    });
  }
});

test('probeHealthRowLive: row present with status error/warn and a real message -> verdict present (still broken)', async () => {
  const out = await withStubbedCoreResults(
    [{ name: 'Probe test: fixture row', status: 'error', message: 'still broken' }],
    () => probeHealthRowLive('Probe test: fixture row'),
  );
  assert.equal(out.verdict, 'present');
});

test('probeHealthRowLive: row absent from every status -> verdict unknown, never a silent pass', async () => {
  const out = await withStubbedCoreResults(
    [{ name: 'Some other row', status: 'pass', message: 'unrelated' }],
    () => probeHealthRowLive('Probe test: never-computed row'),
  );
  assert.equal(out.verdict, 'unknown');
});

test('probeHealthRowLive: row only appears as a warn-status credential-skip placeholder -> verdict unknown, not present or absent', async () => {
  // Real shape checkCronHealth()/checkSecretsHealth()/etc. emit when a
  // required token is missing (see module header) — the single placeholder
  // row name can collide with a real check's own success-path name.
  const out = await withStubbedCoreResults(
    [{ name: 'Cron: health', status: 'warn', message: 'Skipped — no GH_TOKEN available (local run)' }],
    () => probeHealthRowLive('Cron: health'),
  );
  assert.equal(out.verdict, 'unknown');
});

test('probeHealthRowLive: row only appears as a PASS-status checkout-skip placeholder -> verdict unknown, not a false pass (ship-check finding)', async () => {
  // Real shape checkSync()'s "Sync: review-texts vs reviews.json" row when
  // the private review-texts repo isn't checked out — status 'pass', not
  // 'warn'. A card targeting this exact row must not exit 0 just because
  // this sandbox never actually re-ran the real check.
  const out = await withStubbedCoreResults(
    [{ name: 'Sync: review-texts vs reviews.json', status: 'pass', message: 'Skipped — review-texts not checked out (private repo)' }],
    () => probeHealthRowLive('Sync: review-texts vs reviews.json'),
  );
  assert.equal(out.verdict, 'unknown');
});

test('probeHealthRowLive: row only appears as a parenthetical PASS-status skip placeholder -> verdict unknown', async () => {
  // Real shape checkQuality()'s star-vs-score / missing-contentTier / etc.
  // rows use "Skipped (...)" (parentheses, no em dash) at status 'pass'.
  const out = await withStubbedCoreResults(
    [{ name: 'Quality: star-vs-score mismatch', status: 'pass', message: 'Skipped (review-texts not checked out)' }],
    () => probeHealthRowLive('Quality: star-vs-score mismatch'),
  );
  assert.equal(out.verdict, 'unknown');
});

test('probeHealthRowLive: name matching truncates at the same 120-char bound check-health-row-absent.js encodes with', async () => {
  const longName = 'Z'.repeat(300);
  const out = await withStubbedCoreResults(
    [{ name: longName.slice(0, 120), status: 'pass', message: 'ok' }],
    () => probeHealthRowLive(longName),
  );
  assert.equal(out.verdict, 'absent');
});

test('isSafeCheckCommand accepts the --row-b64 ... --live form used to invoke this probe', () => {
  const token = b64url('Probe test: fixture row');
  assert.equal(isSafeCheckCommand(`node scripts/check-health-row-absent.js --row-b64 ${token} --live`), true);
});

test('check-health-row-absent.js --live: exit code follows the probe verdict (0 absent, 1 present, 3 unknown)', async () => {
  const row = 'Probe test: fixture row';
  const token = b64url(row);
  const argv = ['node', 'check-health-row-absent.js', '--row-b64', token, '--live'];

  assert.equal(
    await withStubbedCoreResults([{ name: row, status: 'pass', message: 'ok' }], () => checkMain(argv)),
    0,
  );
  assert.equal(
    await withStubbedCoreResults([{ name: row, status: 'error', message: 'broken' }], () => checkMain(argv)),
    1,
  );
  assert.equal(
    await withStubbedCoreResults([], () => checkMain(argv)),
    3,
  );
});

test('check-health-row-absent.js: --live reports fixed even while a stale/fake snapshot still lists the row as present (acceptance criterion)', async () => {
  const row = `Probe test: acceptance fixture ${process.pid}`;
  const token = b64url(row);

  // SNAPSHOT_PATH lives entirely inside SNAPSHOT_FIXTURE_DIR (a throwaway
  // mkdtemp dir wired in via HEALTH_SNAPSHOT_OVERRIDE at file load time) —
  // no backup/restore needed, nothing here ever touches the real file.
  fs.mkdirSync(path.dirname(SNAPSHOT_PATH), { recursive: true });
  fs.writeFileSync(SNAPSHOT_PATH, JSON.stringify({
    generatedAt: new Date().toISOString(),
    errors: [],
    warns: [{ name: row, status: 'warn', message: 'still broken (fixture)' }],
  }, null, 2));

  // Non-live: reads the (fixture) snapshot, which still lists the row -> FAIL.
  const staleCode = await checkMain(['node', 'check-health-row-absent.js', '--row-b64', token]);
  assert.equal(staleCode, 1, 'non-live path should still see the fixture snapshot as present');

  // Live: the fix already landed (stubbed as status pass) -> PASS, despite
  // the snapshot file on disk not having caught up yet.
  const liveCode = await withStubbedCoreResults(
    [{ name: row, status: 'pass', message: 'fixed' }],
    () => checkMain(['node', 'check-health-row-absent.js', '--row-b64', token, '--live']),
  );
  assert.equal(liveCode, 0, '--live should report the row fixed despite the stale snapshot');
});

test('a probe run performs zero real fs writes (spy on the REAL, unpatched fs)', { timeout: 45000 }, async () => {
  const realFs = require('node:fs');
  let realWriteCalls = 0;
  const originalWrite = realFs.writeFileSync;
  const originalAppend = realFs.appendFileSync;
  realFs.writeFileSync = (...args) => { realWriteCalls++; return originalWrite(...args); };
  realFs.appendFileSync = (...args) => { realWriteCalls++; return originalAppend(...args); };
  try {
    // Real (unstubbed) computeCoreHealthResults — exercises the actual
    // checkDispatchOutcomes dryRun path and the fs monkey-patch backstop
    // together, against this machine's real local data.
    const { result, fetchCalls } = await withOfflineGh(() => probeHealthRowLive('__health-row-probe-test-zero-writes__'));
    // The probe swaps fs writes for no-ops, so the spy above never sees one made
    // inside it; writeAttempted is what records a blocked write.
    assert.equal(result.writeAttempted, false, 'a core check attempted a write during the probe');
    // BRO-5164: checkFeedbackBacklog runs in core now; offline means zero live fetches.
    assert.deepEqual(fetchCalls, []);
  } finally {
    realFs.writeFileSync = originalWrite;
    realFs.appendFileSync = originalAppend;
  }
  assert.equal(realWriteCalls, 0, `probeHealthRowLive performed ${realWriteCalls} real fs write(s)`);
});

// Card #794 adversarial ship-check finding: checkStuckPipelineItems() calls
// overnight-digest.js's gatherDigest(), which by default runs a real
// `git fetch` — a subprocess write to FETCH_HEAD/remote-tracking refs the
// fs-write monkey-patch above cannot see or block, since it's a child
// process, not a Node fs call. checkStuckPipelineItems() passes
// `skipFetch: true` specifically to avoid adding this to the probe's side
// effects. The whole-probe no-fetch contract is covered by
// autofix-canary-probe.test.mjs (BRO-3823).
test('checkStuckPipelineItems calls gatherDigest with skipFetch (no added git-fetch side effect)', () => {
  const overnightDigestPath = require.resolve('./overnight-digest.js');
  const realDigest = require(overnightDigestPath);
  const original = require.cache[overnightDigestPath];
  let capturedOpts = null;
  require.cache[overnightDigestPath] = {
    id: overnightDigestPath,
    filename: overnightDigestPath,
    loaded: true,
    exports: {
      ...realDigest,
      gatherDigest: (opts) => { capturedOpts = opts; return { stuck: {}, errors: [] }; },
      stuckSignals: () => [],
    },
  };
  try {
    delete require.cache[HEALTH_CHECK_PATH];
    const { checkStuckPipelineItems } = require('../health-check.js');
    checkStuckPipelineItems();
    assert.equal(capturedOpts.repo, require('./repo-root.js').MAIN_REPO_ROOT);
  } finally {
    if (original) require.cache[overnightDigestPath] = original;
    else delete require.cache[overnightDigestPath];
    delete require.cache[HEALTH_CHECK_PATH];
  }
  assert.equal(capturedOpts?.skipFetch, true, 'checkStuckPipelineItems() must call gatherDigest with skipFetch: true');
});

test('a probe run never touches the dispatch-outcome-digest-state.json trend cache (regression pin on the one known writer among the core checks)', { timeout: 45000 }, async () => {
  const before = fs.existsSync(DISPATCH_STATE_PATH) ? fs.statSync(DISPATCH_STATE_PATH).mtimeMs : null;
  await withOfflineGh(() => probeHealthRowLive('__health-row-probe-test-no-state-write__'));
  const after = fs.existsSync(DISPATCH_STATE_PATH) ? fs.statSync(DISPATCH_STATE_PATH).mtimeMs : null;
  assert.equal(after, before, 'dispatch-outcome-digest-state.json mtime changed across a probe run');
});

test('two concurrent in-process probe calls stay side-effect-free (reentrancy — ship-check finding, task #1224)', async () => {
  // The original write-disable window was not reentrant: the first of two
  // overlapping calls to finish would restore the REAL fs.writeFileSync
  // while the second call was still mid-flight, un-protecting it. Real
  // usage always runs --live as a fresh CLI process (never overlapping
  // in-process calls), but Promise.all-ing two probes in the same process
  // must still never leak a real write.
  const realFs = require('node:fs');
  let realWriteCalls = 0;
  const originalWrite = realFs.writeFileSync;
  realFs.writeFileSync = (...args) => { realWriteCalls++; return originalWrite(...args); };
  try {
    // One shared stub (not two nested withStubbedCoreResults calls) — the
    // require.cache-swap trick this test file uses for stubbing is itself
    // not reentrant, so overlapping it would test the test harness's race,
    // not health-row-probe.js's. The fs-write-disable reentrancy under test
    // lives entirely inside health-row-probe.js's own withWritesDisabled.
    const [a, b] = await withStubbedCoreResults(
      [
        { name: 'Row A', status: 'pass', message: 'ok' },
        { name: 'Row B', status: 'error', message: 'broken' },
      ],
      () => Promise.all([probeHealthRowLive('Row A'), probeHealthRowLive('Row B')]),
    );
    assert.equal(a.verdict, 'absent');
    assert.equal(b.verdict, 'present');
  } finally {
    realFs.writeFileSync = originalWrite;
  }
  assert.equal(realWriteCalls, 0, `overlapping probes performed ${realWriteCalls} real fs write(s)`);
});

// BRO-3833 cousin: `Cron failed: X` and `Cron: X` are one check's row under two
// names, so a card filed from the failed row must verify against the sibling.
test('findRowForTarget: Cron failed falls back to the same cron\'s Cron: row', () => {
  const { findRowForTarget } = require('./health-row-probe.js');
  const rows = [{ name: 'Cron: Update Show Status', status: 'pass', message: '1h ago, success' }];
  assert.equal(findRowForTarget(rows, 'Cron failed: Update Show Status'), rows[0]);
  // exact match wins over the sibling
  const both = [rows[0], { name: 'Cron failed: Update Show Status', status: 'warn', message: 'x' }];
  assert.equal(findRowForTarget(both, 'Cron failed: Update Show Status'), both[1]);
  // no sibling fallback for other names, or when the sibling is absent
  assert.equal(findRowForTarget(rows, 'Cron failed: Other'), undefined);
  assert.equal(findRowForTarget(rows, 'Something else'), undefined);
});

test('BRO-9199: digest-only unlanded row requires live evidence even for an old command', async () => {
  const { UNLANDED_DIGEST_NAME } = require('./job-continuation.js');
  const { rowAbsentCheckCmd } = require('./health-row-check-cmd.js');
  assert.match(rowAbsentCheckCmd(UNLANDED_DIGEST_NAME), / --live$/);
  const token = Buffer.from(UNLANDED_DIGEST_NAME).toString('base64url');
  assert.equal(await checkMain(['node', 'check-health-row-absent.js', '--row-b64', token]), 3);
});

test('BRO-9199: live digest probe distinguishes failed, landed and unavailable ledgers', async () => {
  const { UNLANDED_DIGEST_NAME } = require('./job-continuation.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'unlanded-probe-'));
  const audit = path.join(root, 'data', 'audit');
  const nowMs = Date.parse('2026-12-13T12:00:00Z');
  const opts = { root, nowMs, isStrandedShaLanded: () => false };
  try {
    assert.equal((await probeHealthRowLive(UNLANDED_DIGEST_NAME, opts)).verdict, 'unknown');
    fs.mkdirSync(audit, { recursive: true });
    const write = (event) => fs.writeFileSync(path.join(audit, 'dispatch-ledger.jsonl'), [
      { ts: '2026-12-13T10:00:00Z', event: 'launch', taskId: 'linear:BRO-42', workspaceRef: 'headless:BRO-42' },
      { ts: '2026-12-13T10:10:00Z', event, taskId: 'linear:BRO-42' },
    ].map(JSON.stringify).join('\n'));
    write('job-failed');
    const failed = await probeHealthRowLive(UNLANDED_DIGEST_NAME, opts);
    assert.equal(failed.verdict, 'present');
    assert.match(failed.matched.message, /BRO-42 \(failed\)/);
    fs.appendFileSync(path.join(audit, 'dispatch-ledger.jsonl'), '\n{bad json');
    assert.equal((await probeHealthRowLive(UNLANDED_DIGEST_NAME, opts)).verdict, 'present');
    write('job-done');
    assert.equal((await probeHealthRowLive(UNLANDED_DIGEST_NAME, opts)).verdict, 'absent');
    fs.writeFileSync(path.join(audit, 'reconcile-report.jsonl'), '{bad json');
    assert.equal((await probeHealthRowLive(UNLANDED_DIGEST_NAME, opts)).verdict, 'absent');
  } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
});

test('BRO-9199: Mac-local row names require live evidence', () => {
  const { rowRequiresLive } = require('./health-row-check-cmd.js');
  assert.equal(rowRequiresLive('Autofix: daily canary (dispatch pipeline proof)'), true);
  assert.equal(rowRequiresLive('Infra: /private/tmp'), true);
});
