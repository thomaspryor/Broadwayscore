// BRO-10063: three Mac jobs were killed at 14.7 to 20.5 GB and the kill note only gave the total, so
// nobody could tell a runaway from many parallel children. The note now says what the tree was made of.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const cap = require('../../scripts/lib/job-memory-cap.js');
const GB = 1024 ** 3;
const GBKB = 1024 * 1024;

test('labels name the program and script, never raw arguments', () => {
  const cases = {
    'claude --print --model x': 'claude',
    '/opt/homebrew/bin/node --max-old-space-size=8192 /r/node_modules/.bin/tsc --noEmit': 'node tsc',
    'node scripts/rebuild-all-reviews.js --token=SECRET': 'node rebuild-all-reviews.js',
    '/opt/homebrew/bin/node --test-timeout 300000 tests/unit/a.test.mjs': 'node', // a bare flag value stops the search
    'node --test --test-reporter=tap tests/unit/a.test.mjs': 'node --test',
    '/bin/zsh -c curl https://x.test/SECRET': 'zsh inline',
    '/bin/zsh -lc cat /tmp/SECRET.sh': 'zsh inline',
    'node -e require("/SECRET.js")': 'node inline',
    'python3 https://x.test/?key=SECRET': 'python3',
    'node SECRET': 'node',
    'node --eval=fetch(x) https://h/services/SECRET': 'node inline',
    'bash -Ec KEY=ab/SECRET123 node x': 'bash inline',
    'node --api-key abc/SECRET x.js': 'node',
    '-zsh': 'zsh',
    '(git) weird': 'other',
  };
  for (const [args, want] of Object.entries(cases)) assert.equal(cap.processLabel(args), want, args);
  assert.ok(!Object.keys(cases).map(cap.processLabel).join().includes('SECRET'));
});

test('parallel test files share one line, so a wide test run is visible', () => {
  const procs = Array.from({ length: 20 }, (_, i) => ({ pid: 200 + i, bytes: 0.5 * GB }));
  procs.push({ pid: 100, bytes: 1.5 * GB }, { pid: 101, bytes: 2 * GB }, { pid: 102, bytes: 0.1 * GB });
  let argv;
  const text = cap.describeTree({ procs }, (cmd, args) => {
    argv = [cmd, ...args];
    // 102 exited before ps ran
    return ['  100 claude --print', '  101 node /r/node_modules/.bin/tsc --noEmit',
      ...Array.from({ length: 20 }, (_, i) => `  ${200 + i} /opt/homebrew/bin/node /r/tests/unit/t${i}.test.mjs`)].join('\n');
  });
  assert.equal(text, '23 procs, most: node test files x20 10.0GB, node tsc 2.0GB, claude 1.5GB');
  assert.equal(argv[0], 'ps');
  assert.ok(argv.includes('-ww'), 'macOS ps cuts arguments without it');
});

test('a failed ps keeps the count; ps exit 1 with output (one pid gone) is still used', () => {
  const entry = { procs: [{ pid: 5, bytes: GB }, { pid: 6, bytes: GB }] };
  assert.equal(cap.describeTree(entry, () => { throw new Error('ps gone'); }), '2 procs');
  assert.equal(cap.describeTree(entry, () => { throw Object.assign(new Error('exit 1'), { stdout: '5 claude\n' }); }),
    '2 procs, most: claude 1.0GB, exited 1.0GB');
  assert.equal(cap.memoryCapReason({ memGB: 14.7, strikes: 2 }, 8), 'memory-cap 8GB (tree memory 14.7GB over 2 consecutive passes)');
});

test('the real ps on this machine labels this process', () => {
  const text = cap.describeTree({ procs: [{ pid: process.pid, bytes: GB }] });
  assert.match(text, /^1 procs, most: node\b.* 1\.0GB$/);
});

test('watchdog pass: the ledger reason names the tree, read before the kill', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memnames-'));
  const order = [];
  const rows = [{ pid: 100, ppid: 1, pgid: 100, rssKB: 6 * GBKB }, { pid: 101, ppid: 100, pgid: 100, rssKB: 6 * GBKB }];
  const ledgerRows = [];
  const run = (now) => cap.runLeasePass({
    jobs: [{ key: 'j', pid: 100, taskId: 't', jobId: 'j' }], rows, statePath: path.join(dir, 's.json'), capGB: 8, now, log: () => {},
    ledger: { JOB_EVENTS: { FAILED: 'job-failed' }, appendEntry: (e) => ledgerRows.push(e) },
    describeFn: (k) => { order.push('describe'); return `${k.procs.length} procs, most: x ${(k.procs[0].bytes / GB).toFixed(1)}GB`; },
    killFn: async () => { order.push('kill'); },
  });
  const t = Date.now();
  await run(t);
  await run(t + 60_000);
  fs.rmSync(dir, { recursive: true, force: true });
  assert.deepEqual(order, ['describe', 'kill']);
  assert.equal(ledgerRows[0].reason, 'memory-cap 8GB (tree memory 12.0GB over 2 consecutive passes; 2 procs, most: x 6.0GB)');
});

test('runner kill: errorDetail, which becomes the card note, names the tree', async () => {
  const { runClaudeCli } = require('../../scripts/lib/claude-cli.js');
  const { buildEndSummary } = require('../../scripts/lib/headless-end-report.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memnames-cli-'));
  const bin = path.join(dir, 'fake-claude.sh');
  fs.writeFileSync(bin, '#!/bin/sh\nexec sleep 30\n', { mode: 0o755 });
  let pid = null;
  const r = await runClaudeCli({
    prompt: 'x', cwd: dir, env: { CLAUDE_BIN: bin }, memoryCapGB: 1, memorySampleMs: 50, graceMs: 200, timeoutMs: 20_000,
    sampleRows: () => (pid ? [{ pid, ppid: 1, pgid: pid, rssKB: 5 * GBKB }] : []),
    onSpawn: (p) => { pid = p; },
  });
  fs.rmSync(dir, { recursive: true, force: true });
  assert.match(r.errorDetail, /; 1 procs, most: (?:sleep|sh fake-claude\.sh) 5\.0GB\)$/);
  assert.match(buildEndSummary({ ok: false, stage: r.stage, endReason: r.errorDetail }), /1 procs, most: (?:sleep|sh fake-claude\.sh) 5\.0GB/);
});

test('watchdog backstop kill: runJob hands its ledger reason to the card and writes no second row', async () => {
  const ledger = require('../../scripts/lib/dispatch-ledger.js');
  const storage = require('../../scripts/lib/mac-storage-budget.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memnames-run-'));
  fs.writeFileSync(path.join(dir, 'claude'), '#!/bin/sh\ncat >/dev/null\nkill -TERM $$\n', { mode: 0o755 });
  const env = { CLAUDE_BIN: path.join(dir, 'claude'), BSC_DISPATCH_DISK_FLOOR_GB: '0', BSC_JOB_LEASE_ROOT: path.join(dir, 'leases') };
  const prev = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  const saved = { append: ledger.appendEntry, read: ledger.readEntries, acquire: storage.acquireStorage, err: console.error };
  const reason = 'memory-cap 8GB (tree memory 14.7GB over 2 consecutive passes; 9 procs, most: node x9 14.0GB)';
  const rows = [];
  ledger.appendEntry = (e) => { rows.push(e); return e; };
  ledger.readEntries = () => rows.filter((r) => r.jobId).slice(0, 1).map((r) => ({ event: 'job-failed', jobId: r.jobId, killedBy: 'watchdog-memory-cap', reason }));
  storage.acquireStorage = () => () => {};
  const router = require('../../scripts/lib/owner-alert-router.js'); // on the Mac a spawn resolves a real alert
  const savedResolve = router.resolveCondition;
  router.resolveCondition = () => {};
  let logFile = null;
  console.error = () => {};
  Object.assign(process.env, env);
  try {
    const res = await require('../../scripts/lib/bsc-runner.js').runJob({
      prompt: 'x', killSwitchEnv: 'NO_SUCH_SWITCH', memoryPressureFn: () => null, jobToWaitForFn: () => null,
      loginAdmissionFn: () => ({ ok: true }), isolate: false, cwd: dir, taskId: `test:memcap-${process.pid}`,
    });
    logFile = res.logFile;
    assert.equal(res.endReason, reason);
    assert.equal(rows.filter((r) => r.event === 'job-failed').length, 0);
  } finally {
    router.resolveCondition = savedResolve; if (logFile) fs.rmSync(logFile, { force: true });
    ledger.appendEntry = saved.append; ledger.readEntries = saved.read; storage.acquireStorage = saved.acquire; console.error = saved.err;
    for (const [k, v] of Object.entries(prev)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
