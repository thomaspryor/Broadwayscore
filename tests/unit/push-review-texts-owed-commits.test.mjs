// BRO-5261 S15 (BRO-3599 follow-on): push-review-texts used to exit 0 on a
// clean index, so a mid-run checkpoint commit whose own push had failed
// (collect-review-texts.js pushReviewTextsCheckpoint, the recover-* scripts)
// was never pushed and was lost when the job ended. Runs the action's real
// run script against a local bare origin.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const yaml = require('js-yaml');
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const action = yaml.load(fs.readFileSync(path.join(ROOT, '.github/actions/push-review-texts/action.yml'), 'utf8'));
const step = action.runs.steps.find((s) => s.id === 'push');
// The lease sync/enforce lines fetch the shared lease store over the network
// and are not what this test is about.
const SCRIPT = step.run.split('\n').filter((l) => !l.includes('opening-night-lease.js')).join('\n');
const TOKEN = 'test-token';
const { MARKER_NAME } = require(path.join(ROOT, 'scripts/lib/review-texts-pushed-marker.js'));
const URL_IN_ACTION = `https://x-access-token:${TOKEN}@github.com/thomaspryor/broadway-review-texts.git`;

// Inside a git hook or land gate GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE are set
// and would point every git call here at the real repo.
const CLEAN_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_(DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|COMMON_DIR|PREFIX)$/.test(k)));
const git = (cwd, ...a) => execFileSync('git', a, { cwd, env: CLEAN_ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function setup() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'push-rt-owed-'));
  const origin = path.join(tmp, 'origin.git');
  const ws = path.join(tmp, 'ws');
  const rt = path.join(ws, 'data', 'review-texts');
  fs.mkdirSync(path.join(ws, 'data'), { recursive: true });
  fs.symlinkSync(path.join(ROOT, 'scripts'), path.join(ws, 'scripts'));
  git(tmp, 'init', '-q', '--bare', '-b', 'main', origin);
  const seed = path.join(tmp, 'seed');
  git(tmp, 'clone', '-q', origin, seed);
  git(seed, 'config', 'user.email', 't@t'); git(seed, 'config', 'user.name', 't');
  fs.mkdirSync(path.join(seed, 'show-a'));
  fs.writeFileSync(path.join(seed, 'show-a', 'one.json'), '{"a":1}\n');
  git(seed, 'add', '-A'); git(seed, 'commit', '-qm', 'base'); git(seed, 'push', '-q', 'origin', 'HEAD:main');
  git(tmp, 'clone', '-q', '--depth', '1', '--branch', 'main', `file://${origin}`, rt);
  git(rt, 'config', 'user.email', 't@t'); git(rt, 'config', 'user.name', 't');
  const out = path.join(tmp, 'gh-output');
  fs.writeFileSync(out, '');
  // BRO-7948: the action reports pushed=true when $RUNNER_TEMP holds the
  // "earlier in-job push" marker. On an Actions runner the inherited
  // RUNNER_TEMP is the whole job's temp dir, where other tests had left that
  // marker, so every case gets its own.
  const runnerTemp = path.join(tmp, 'runner-temp');
  fs.mkdirSync(runnerTemp);
  return { tmp, origin, ws, rt, out, runnerTemp };
}

function runAction({ ws, rt, out, origin, runnerTemp }, inherited = {}) {
  return spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', SCRIPT], {
    cwd: rt,
    encoding: 'utf8',
    timeout: 120000,
    env: {
      ...CLEAN_ENV,
      ...inherited,
      GITHUB_WORKSPACE: ws,
      GITHUB_OUTPUT: out,
      RUNNER_TEMP: runnerTemp,
      REVIEW_TEXTS_TOKEN: TOKEN,
      COMMIT_MSG: 'data: test',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `url.file://${origin}.insteadOf`,
      GIT_CONFIG_VALUE_0: URL_IN_ACTION,
    },
  });
}

const originLog = (origin) => git(origin, 'log', '--format=%s', 'main');

test('a clean index with an unpushed checkpoint commit pushes it', () => {
  const s = setup();
  try {
    fs.writeFileSync(path.join(s.rt, 'show-a', 'two.json'), '{"b":2}\n');
    git(s.rt, 'add', '-A'); git(s.rt, 'commit', '-qm', 'chore: Checkpoint review texts (1 collected)');
    const r = runAction(s);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(originLog(s.origin), /Checkpoint review texts/, 'the owed commit reached origin');
    assert.match(fs.readFileSync(s.out, 'utf8'), /pushed=true/);
    assert.match(r.stdout, /1 earlier commit\(s\) are unpushed/);
  } finally {
    fs.rmSync(s.tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('a clean index with nothing owed exits 0 without pushing', () => {
  const s = setup();
  try {
    const before = originLog(s.origin);
    const r = runAction(s);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /No review-texts changes to push/);
    assert.equal(originLog(s.origin), before);
    assert.doesNotMatch(fs.readFileSync(s.out, 'utf8'), /pushed=true/);
  } finally {
    fs.rmSync(s.tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

// BRO-7948: this file's "nothing owed" case was red on every land run for
// weeks because it read the job's real RUNNER_TEMP. Seed the marker in the
// inherited dir and show the action under test does not see it.
test('a marker in the inherited RUNNER_TEMP does not leak into the action run', () => {
  const s = setup();
  const outer = fs.mkdtempSync(path.join(os.tmpdir(), 'push-rt-outer-'));
  try {
    fs.writeFileSync(path.join(outer, MARKER_NAME), '1\n');
    const r = runAction(s, { RUNNER_TEMP: outer });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /No review-texts changes to push/);
    assert.doesNotMatch(fs.readFileSync(s.out, 'utf8'), /pushed=true/);
  } finally {
    fs.rmSync(outer, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    fs.rmSync(s.tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('a clean index after an earlier in-job push still reports pushed=true', () => {
  const s = setup();
  try {
    fs.writeFileSync(path.join(s.runnerTemp, MARKER_NAME), '1\n');
    const r = runAction(s);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(fs.readFileSync(s.out, 'utf8'), /pushed=true/);
  } finally {
    fs.rmSync(s.tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

// Class guard: every test that runs this action's script must hand it a
// RUNNER_TEMP of its own. One that inherits the job's can be fed a stale
// marker (a false pushed=true) and leaves its pushed-files list behind.
test('every test that runs the push-review-texts script sets its own RUNNER_TEMP', () => {
  const dir = path.join(ROOT, 'tests/unit');
  const runners = fs.readdirSync(dir).filter((f) => /\.test\.(mjs|js)$/.test(f)).filter((f) => {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    return src.includes('push-review-texts/action.yml') && /spawnSync\(\s*'bash'/.test(src);
  });
  assert.ok(runners.length >= 4, `expected the known runners, found ${runners.join(', ')}`);
  const inheriting = runners.filter((f) => !/RUNNER_TEMP\s*:/.test(fs.readFileSync(path.join(dir, f), 'utf8')));
  assert.deepEqual(inheriting, [], 'these tests run the action script with the inherited RUNNER_TEMP');
});

test('a staged change is committed and pushed as before', () => {
  const s = setup();
  try {
    fs.writeFileSync(path.join(s.rt, 'show-a', 'three.json'), '{"c":3}\n');
    const r = runAction(s);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(originLog(s.origin), /^data: test/);
    assert.match(fs.readFileSync(s.out, 'utf8'), /pushed=true/);
  } finally {
    fs.rmSync(s.tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

// A prior checkpoint can be committed before this action stages anything.
// It must be checked even if the on-disk file is later repaired.
function checkpoint(t) {
  const s = setup();
  t.after(() => fs.rmSync(s.tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return s;
}

test('an invalid committed rename cannot replace a good upstream file', (t) => {
  const s = checkpoint(t);
  const base = git(s.rt, 'rev-parse', 'HEAD');
  const file = 'show-a/new review.json';
  git(s.rt, 'mv', 'show-a/one.json', file);
  fs.writeFileSync(path.join(s.rt, file), '{\n<<<<<<<< HEAD\n"n":1\n========\n"n":2\n>>>>>>>> replay\n}\n');
  git(s.rt, 'commit', '-aqm', 'checkpoint');
  const r = runAction(s, { GIT_ALLOW_PROTOCOL: 'file', PUSH_RESCUE_DISABLE: '1' });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout + r.stderr, /outgoing review JSON/);
  assert.equal(git(s.origin, 'rev-parse', 'main'), base);
  assert.doesNotMatch(fs.readFileSync(s.out, 'utf8'), /pushed=true/);
});

test('a rejected checkpoint rescues new files, replay holds corrupt bytes and links and restores the sound review', (t) => {
  const s = checkpoint(t);
  const good = 'show-a/outlet--one.json';
  const bad = 'show-a/outlet--two.json';
  const link = 'show-a/outlet--three.json';
  const mixed = 'show-a/outlet--four.json';
  const text = '{"criticName":"Renée","showId":"show-a","outletId":"outlet"}\n';
  fs.writeFileSync(path.join(s.rt, good), text);
  fs.writeFileSync(path.join(s.rt, bad), Buffer.concat([Buffer.from('{"text":"'), Buffer.from([255]), Buffer.from('"}')]));
  fs.writeFileSync(path.join(s.rt, mixed), '{"body":"private-fixture"');
  git(s.rt, 'add', '-A'); git(s.rt, 'commit', '-qm', 'checkpoint');
  const base = git(s.rt, 'rev-parse', 'HEAD^');
  const r = runAction(s, { GIT_ALLOW_PROTOCOL: 'file', PUSH_RESCUE_DISABLE: '0' });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout + r.stderr, /private-fixture/);
  assert.equal(git(s.origin, 'rev-parse', 'main'), base);
  const ref = git(s.origin, 'for-each-ref', '--format=%(refname)', 'refs/heads/push-rescue/');
  assert.match(ref, /^refs\/heads\/push-rescue\//);
  // Replay the branch that the real action saved, including a second
  // rescue that has a symlink pointing at the valid JSON literal null.
  const seed = path.join(s.tmp, 'seed');
  fs.symlinkSync('null', path.join(seed, link));
  git(seed, 'add', link); git(seed, 'commit', '-qm', 'invalid mode');
  git(seed, 'push', '-q', 'origin', 'HEAD:' + ref.replace(/-([^-]+)-([0-9a-f]{40})$/, '-link-$2'));
  const replay = { ...s, rt: path.join(s.tmp, 'replay') };
  git(s.tmp, 'clone', '-q', '--depth', '1', '--branch', 'main', 'file://' + s.origin, replay.rt);
  const manifest = path.join(replay.tmp, 'manifest.json');
  const ev = spawnSync(process.execPath, [path.join(ROOT, 'scripts/lib/push-rescue.js'), 'replay', '--manifest=' + manifest], {
    cwd: replay.rt, encoding: 'utf8', timeout: 30000,
    env: { ...CLEAN_ENV, GIT_ALLOW_PROTOCOL: 'file', GITHUB_OUTPUT: replay.out, PUSH_RESCUE_MAIN_WINS: '' },
  });
  assert.equal(ev.status, 0, ev.stdout + ev.stderr);
  const { failed, refs } = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  assert.deepEqual(failed, []);
  assert.equal(refs.length, 2, ev.stdout + ev.stderr);
  const { prunable, waitingForPerson } = require('../../scripts/lib/push-rescue.js');
  // Even after the good file has reached main, both held branches must remain.
  const matches = (p) => git(s.rt, 'rev-parse', 'HEAD:' + p);
  assert.deepEqual(prunable({ refs }, matches), []);
  assert.deepEqual(waitingForPerson({ refs }), refs);
  refs.sort((a, b) => b.restored.length - a.restored.length);
  assert.equal(refs[1].keepForHuman, true);
  assert.deepEqual(refs[1].restored, []);
  assert.deepEqual(refs[1].conflicts.map(x => x.path), [link]);
  assert.equal(refs[0].keepForHuman, true);
  assert.deepEqual(refs[0].restored, [good]);
  assert.deepEqual(Object.keys(refs[0].restoredBlobs), [good]);
  assert.deepEqual(refs[0].conflicts.map(x => x.path).sort(), [bad, mixed].sort());
  assert.equal(fs.readFileSync(path.join(replay.rt, good), 'utf8'), text);
  for (const f of [bad, link, mixed]) assert.equal(fs.lstatSync(path.join(replay.rt, f), { throwIfNoEntry: false }), undefined);
});

// Use the actual action and a local, shallow checkout. Hook only the verifier
// invocation so a competing publisher can win immediately before the first
// push. All Git transports except local files are disabled.
function observedAction(s, scenario) {
  const bin = path.join(s.tmp, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'sleep'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'node'), [
    '#!/bin/sh', 'set -eu',
    'case "$1" in',
    '  */outgoing-review-json.js)',
    '    tip=$("$REAL_NODE" "$@")',
    '    echo "$tip" >> "$TRACE_TIPS"',
    '    case "$SCENARIO" in',
    '      empty) exit 0 ;;',
    '      malformed) echo "$tip $tip"; exit 0 ;;',
    '      failed) echo "$tip"; exit 1 ;;',
    '      advance-local) git commit --allow-empty -qm later ;;',
    '      race*)',
    '        if [ "$(wc -l < "$TRACE_TIPS")" -eq 1 ]; then',
    '          git -C "$WRITER" push -q origin HEAD:main',
    '        elif [ "$SCENARIO" = race-failure ]; then exit 1; fi ;;',
    '    esac',
    '    echo "$tip" ;;',
    '  *) exec "$REAL_NODE" "$@" ;;',
    'esac', '',
  ].join('\n'), { mode: 0o755 });
  const trace = path.join(s.tmp, 'checked');
  const out = runAction(s, {
    PATH: bin + path.delimiter + CLEAN_ENV.PATH, GIT_ALLOW_PROTOCOL: 'file',
    PUSH_RESCUE_DISABLE: scenario === 'race-failure' ? '0' : '1', REAL_NODE: process.execPath, TRACE_TIPS: trace,
    WRITER: path.join(s.tmp, 'seed'), SCENARIO: scenario,
  });
  assert.ok(fs.existsSync(trace), out.stdout + out.stderr);
  return { out, tips: fs.readFileSync(trace, 'utf8').trim().split('\n') };
}

for (const scenario of ['empty', 'malformed', 'failed', 'advance-local', 'race', 'race-failure']) {
  test('only the validated commit can reach main: ' + scenario, (t) => {
    const s = checkpoint(t);
    const base = git(s.origin, 'rev-parse', 'main');
    const seed = path.join(s.tmp, 'seed');
    fs.writeFileSync(path.join(seed, 'show-a', 'other.json'), '{"b":2}\n');
    git(seed, 'add', '-A'); git(seed, 'commit', '-qm', 'other writer');
    const other = git(seed, 'rev-parse', 'HEAD');
    fs.writeFileSync(path.join(s.rt, 'show-a', 'one.json'), '{"local":1}\n');
    fs.writeFileSync(path.join(s.rt, 'show-a', 'addition.json'), '{"new":1}\n');
    git(s.rt, 'add', '-A'); git(s.rt, 'commit', '-qm', 'checkpoint');
    const local = git(s.rt, 'rev-parse', 'HEAD');
    const { out: r, tips } = observedAction(s, scenario);
    const race = scenario.startsWith('race');
    const ok = scenario === 'race' || scenario === 'advance-local';
    assert.equal(r.status, ok ? 0 : 1, r.stdout + r.stderr);
    if (!ok) {
      assert.match(r.stdout, /publication blocked by outgoing JSON verification/);
      assert.doesNotMatch(r.stdout, /Failed to push review-texts/);
    }
    assert.equal(tips[0], local);
    assert.equal(tips.length, race ? 2 : 1, r.stdout + r.stderr);
    if (race) {
      assert.notEqual(tips[1], tips[0]);
      assert.equal(git(s.rt, 'rev-parse', tips[1] + '^'), other);
      assert.equal(git(s.origin, 'show', 'main:show-a/other.json'), '{"b":2}');
    }
    if (scenario === 'race-failure') {
      const rescue = git(s.origin, 'for-each-ref', '--format=%(refname)', 'refs/heads/push-rescue/');
      assert.match(rescue, new RegExp('^refs/heads/push-rescue/[^/]+-' + other + '$'));
      assert.equal(git(s.origin, 'rev-parse', rescue), tips[1]);
      assert.equal(git(s.origin, 'show', rescue + ':show-a/addition.json'), '{"new":1}');
    }
    if (scenario === 'advance-local') assert.notEqual(git(s.rt, 'rev-parse', 'main'), local);
    assert.equal(git(s.origin, 'rev-parse', 'main'), ok ? tips.at(-1) : race ? other : base);
    assert.equal(/pushed=true/.test(fs.readFileSync(s.out, 'utf8')), ok);
    // The marker is written by earlier checkpoint jobs only. This action
    // reports its own pushes via GITHUB_OUTPUT.
    assert.equal(fs.existsSync(path.join(s.runnerTemp, MARKER_NAME)), false);
  });
}

test('a blocked rescue destination leaves neither partial additions nor a claim on them', (t) => {
  const s = checkpoint(t);
  const base = git(s.rt, 'rev-parse', 'HEAD');
  const first = 'show-a/first.json';
  const blocked = '_pending/z/last.json';
  fs.writeFileSync(path.join(s.rt, first), '{}');
  fs.mkdirSync(path.join(s.rt, '_pending', 'z'), { recursive: true });
  fs.writeFileSync(path.join(s.rt, blocked), '{"a":1}');
  git(s.rt, 'add', '-A'); git(s.rt, 'commit', '-qm', 'checkpoint');
  const ref = 'push-rescue/20261223T110000Z-test-' + base;
  git(s.rt, 'push', '-q', 'origin', 'HEAD:refs/heads/' + ref);
  const seed = path.join(s.tmp, 'seed');
  const manifest = path.join(s.tmp, 'replay.json');
  const dest = path.join(seed, 'show-a');
  const scratch = path.join(s.tmp, 'scratch');
  fs.mkdirSync(scratch);
  fs.mkdirSync(path.join(seed, '_pending', 'z'), { recursive: true });
  // _pending sorts first. Force the second write to fail after it was written.
  fs.renameSync(dest, path.join(s.tmp, 'other'));
  fs.symlinkSync(scratch, dest, 'dir');
  const replay = () => {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts/lib/push-rescue.js'), 'replay', '--manifest=' + manifest], {
      cwd: seed, encoding: 'utf8', timeout: 30000,
      env: { ...CLEAN_ENV, GIT_ALLOW_PROTOCOL: 'file', GITHUB_OUTPUT: s.out, PUSH_RESCUE_MAIN_WINS: '' },
    });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const m = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    assert.equal(m.failed.length, 1, r.stdout + r.stderr);
    assert.deepEqual(m.refs, []);
    assert.equal(fs.existsSync(path.join(seed, blocked)), false);
  };
  replay();
  assert.deepEqual(fs.readdirSync(scratch), []);
  fs.unlinkSync(dest);
  fs.renameSync(path.join(s.tmp, 'other'), dest);
  fs.writeFileSync(path.join(seed, first), 'existing');
  replay();
  assert.equal(fs.readFileSync(path.join(seed, first), 'utf8'), 'existing');

  // Simulate a path being replaced between a successful first write and
  // the second open failing. Rollback must not remove the replacement or
  // allow any other branch to publish from that uncertain checkout.
  const hook = path.join(s.tmp, 'replace-during-write.cjs');
  fs.writeFileSync(hook, [
    "const fs = require('node:fs');",
    "const open = fs.openSync;",
    "fs.openSync = function(p, flags, ...args) {",
    "  if (p === " + JSON.stringify(first) + " && flags === 'wx') {",
    "    const old = " + JSON.stringify(blocked) + ";",
    "    fs.renameSync(old, old + '.saved');",
    "    fs.writeFileSync(old, 'replacement');",
    "  }",
    "  return open.call(this, p, flags, ...args);",
    "};",
  ].join('\n'));
  const out = path.join(s.tmp, 'failed-output');
  const unfinished = manifest + '.failed';
  const result = spawnSync(process.execPath, ['--require', hook, path.join(ROOT, 'scripts/lib/push-rescue.js'),
    'replay', '--manifest=' + unfinished], {
    cwd: seed, encoding: 'utf8', timeout: 30000,
    env: { ...CLEAN_ENV, GIT_ALLOW_PROTOCOL: 'file', GITHUB_OUTPUT: out, PUSH_RESCUE_MAIN_WINS: '' },
  });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /destination changed during rollback/);
  assert.equal(fs.readFileSync(path.join(seed, blocked), 'utf8'), 'replacement');
  assert.equal(fs.existsSync(unfinished), false);
  assert.equal(fs.existsSync(out), false);
});
