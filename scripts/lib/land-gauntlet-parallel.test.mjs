// BRO-9967. Exercise the real parent/child shell and Git against a tiny
// checkout. No project data, npm install, network or actual compiler.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./land-gauntlet.sh', import.meta.url));
const which = name => execFileSync('sh', ['-c', 'command -v "$1"', 'find', name], { encoding: 'utf8' }).trim();

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'gauntlet-parallel-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const out = join(root, 'results');
  const bin = join(root, 'bin');
  for (const dir of [out, bin, join(root, 'scripts/lib')]) mkdirSync(dir, { recursive: true });
  const env = {
    HOME: root, GIT_CONFIG_NOSYSTEM: '1', PATH: dirname(process.execPath) + ':' + process.env.PATH, LC_ALL: 'C',
    REAL_GIT: which('git'), REAL_BASH: which('bash'), REPORT: out, SCRIPT: script,
  };
  const git = (...args) => execFileSync(env.REAL_GIT, args, { cwd: root, env, stdio: 'pipe' });
  git('init', '-q');
  writeFileSync(join(root, 'tracked'), 'initial\n');
  git('add', 'tracked');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture');
  writeFileSync(join(root, 'scripts/compute-gold-lists.js'), '');
  writeFileSync(join(root, 'scripts/lib/bash-integration-test-list.js'), "console.log('fixture.sh');\n");
  writeFileSync(join(root, 'fixture.sh'), 'echo ran > "$REPORT/bash-ran"\n');
  const stub = (name, src) => writeFileSync(join(bin, name), '#!/bin/sh\n' + src + '\n', { mode: 0o755 });
  stub('npx', [
    'test "$*" = "tsc --noEmit" || exit 91',
    // Later Git checks see a different status. Only the state from before tsc is correct.
    'echo compiler >> tracked',
    'exit "${COMPILER_EXIT:-0}"',
  ].join('\n'));
  stub('git', [
    'if [ "$1" = status ]; then',
    '  echo "${GAUNTLET_CHILD:-parent}" >> "$REPORT/readers"',
    '  if [ "$STATUS_FAILURE" = yes ]; then echo partial; exit 7; fi',
    'fi',
    'exec "$REAL_GIT" "$@"',
  ].join('\n'));
  // A slow child must never replace the parent's pre-tsc capture or
  // delete the time of an already completed gate. Wait for a file, not a fixed delay.
  stub('bash', [
    'if [ "$GAUNTLET_CHILD" = 1 ] && [ "$1" = "$SCRIPT" ]; then',
    '  if [ "$CHILD" = missing ]; then exit 8; fi',
    '  if [ "$CHILD" = late ]; then',
    '    n=0',
    '    while [ ! -s "$REPORT/tsc.exit" ]; do',
    '      n=$((n + 1)); [ "$n" -lt 500 ] || exit 9; sleep .02',
    '    done',
    '  fi',
    'fi',
    'exec "$REAL_BASH" "$@"',
  ].join('\n'));
  const read = file => readFileSync(join(out, file), 'utf8');
  const stale = (file, text = 'stale\n') => writeFileSync(join(out, file), text);
  const absent = file => assert.ok(!existsSync(join(out, file)), file + ' must be absent');
  function run(gates, vars = {}) {
    const result = spawnSync(env.REAL_BASH, [script, out], {
      cwd: root, encoding: 'utf8', timeout: 30_000,
      env: { ...env, PATH: bin + ':' + env.PATH, GAUNTLET_GATES: gates, ...vars },
    });
    assert.equal(result.status, 0, result.error?.message || result.stderr);
    assert.doesNotMatch(result.stderr, /tsc-tree-status/);
    absent('tsc-tree-status.tmp');
    const meta = JSON.parse(read('meta.json'));
    assert.deepEqual(meta.gates, gates.split(',').sort());
    return meta;
  }
  return { run, read, stale, absent };
}

test('a delayed background lane cannot replace the TypeScript snapshot or erase foreground timings', t => {
  const f = fixture(t);
  f.stale('tsc-tree-status');
  f.stale('tsc-tree-status.tmp');
  const m = f.run('tsc,bash-integration', { GAUNTLET_PARALLEL: '1', CHILD: 'late' });
  assert.deepEqual(m.exits, { tsc: 0, 'bash-integration': 0 });
  assert.equal(f.read('bash-ran'), 'ran\n');
  assert.equal(f.read('readers'), 'parent\n');
  assert.equal(f.read('tsc-tree-status'), '');
  // EPOCHREALTIME is optional on older bash versions.
  if ('bash-integration' in m.gateSecs) assert.ok(m.gateSecs.tsc >= 0);
});

test('a failed status read removes stale and partial captures without masking a red compiler', t => {
  const f = fixture(t);
  f.stale('tsc-tree-status');
  f.stale('tsc-tree-status.tmp');
  const m = f.run('tsc', { STATUS_FAILURE: 'yes', COMPILER_EXIT: '7' });
  assert.equal(m.exits.tsc, 7);
  f.absent('tsc-tree-status');
});

test('a reused output replaces its clean snapshot with the actual tracked change even on a red run', t => {
  const f = fixture(t);
  f.run('tsc');
  assert.equal(f.read('tsc-tree-status'), '');
  const m = f.run('tsc', { COMPILER_EXIT: '2' });
  assert.equal(m.exits.tsc, 2);
  assert.equal(f.read('tsc-tree-status'), ' M tracked\n');
});

test('a slice that skips tsc clears the previous snapshot and time without reading Git status', t => {
  const f = fixture(t);
  for (const file of ['tsc-tree-status', 'tsc-tree-status.tmp', 'tsc.secs']) f.stale(file);
  const m = f.run('bash-integration');
  assert.equal(m.exits['bash-integration'], 0);
  for (const file of ['tsc-tree-status', 'tsc.secs', 'readers']) f.absent(file);
});

test('a missing parallel result is still red, even with an old successful exit in the directory', t => {
  const f = fixture(t);
  f.stale('bash-integration.secs');
  f.stale('bash-integration.exit', '0\n');
  const m = f.run('tsc,bash-integration', { GAUNTLET_PARALLEL: '1', CHILD: 'missing' });
  assert.deepEqual(m.exits, { tsc: 0, 'bash-integration': 1 });
  f.absent('bash-integration.secs');
  assert.match(f.read('bash-integration.log'), /wrote no result/);
});
