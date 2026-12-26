// BRO-9363: setup-local-data.sh --all must leave data/review-texts and
// data/aggregator-archive as exact mirrors of the broadway-review-texts clone.
// The aggregator-archive copy (and a symlinked review-texts) used to be a
// `cp -a` overlay, so files deleted upstream stayed: a cloud session kept 3
// the-lion-king-1997/jasonraize--*.json rows the private repo had removed, and
// audit-cross-outlet-attributions.js reported false cross-outlet suspects.
// A failed or broken clone must never empty either directory.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd, encoding: 'utf8' }).trim();
const TOKEN = 'testtoken9363';
const CORE_URL = `https://x-access-token:${TOKEN}@github.com/thomaspryor/broadway-scorecard-data.git`;
const CORE_PLAIN = 'https://github.com/thomaspryor/broadway-scorecard-data.git';
const RT_URL = `https://x-access-token:${TOKEN}@github.com/thomaspryor/broadway-review-texts.git`;

// Every file under dir, relative, sorted (the copy's commit stamp excluded).
function listFiles(dir) {
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.push(path.relative(dir, p));
    }
  };
  walk(dir);
  return out.filter((f) => f !== '.review-texts-sha').sort();
}

function write(file, body = '{}') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
}

function fixture(t, { rtFiles = 1000 } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sld-mirror-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const bare = (name, fill) => {
    const seed = path.join(tmp, `${name}-seed`);
    fs.mkdirSync(seed);
    git(seed, 'init', '-q', '-b', 'main');
    fill(seed);
    git(seed, 'add', '-A'); git(seed, 'commit', '-qm', 'seed');
    const origin = path.join(tmp, `${name}.git`);
    git(tmp, 'clone', '-q', '--bare', seed, origin);
    return origin;
  };
  const coreOrigin = bare('core', (s) => { write(path.join(s, 'shows.json'), '[]'); write(path.join(s, 'reviews.json'), '[]'); });
  const rtOrigin = bare('rt', (s) => {
    for (let i = 0; i < rtFiles; i++) write(path.join(s, `show-${i % 20}`, `outlet-${i}--critic.json`));
    // Upstream keeps only one jasonraize row (the 2026-12-15 incident state).
    write(path.join(s, 'the-lion-king-1997', 'jasonraize--nelson-pressley.json'));
    write(path.join(s, 'aggregator-archive', 'dtli', 'kept.html'), '<html>');
  });
  const home = path.join(tmp, 'home');
  fs.mkdirSync(home);
  git(tmp, 'clone', '-q', coreOrigin, path.join(home, 'broadway-scorecard-data'));
  git(path.join(home, 'broadway-scorecard-data'), 'remote', 'set-url', 'origin', CORE_PLAIN);

  const proj = path.join(home, 'proj');
  fs.mkdirSync(path.join(proj, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(proj, 'data'), { recursive: true });
  fs.cpSync(path.join(ROOT, 'scripts/lib'), path.join(proj, 'scripts/lib'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'scripts/setup-local-data.sh'), path.join(proj, 'scripts/setup-local-data.sh'));
  return { tmp, home, proj, rtOrigin, coreOrigin, data: path.join(proj, 'data') };
}

// Stale local state: rows and archive pages the upstream repo has deleted.
function seedStale(rtDir, aaDir) {
  write(path.join(rtDir, 'the-lion-king-1997', 'jasonraize--nelson-pressley.json'));
  write(path.join(rtDir, 'the-lion-king-1997', 'jasonraize--peter-marks.json'));
  write(path.join(rtDir, 'the-lion-king-1997', 'jasonraize--ben-brantley.json'));
  write(path.join(rtDir, 'gone-show', 'old--critic.json'));
  write(path.join(aaDir, 'dtli', 'kept.html'), '<html>');
  write(path.join(aaDir, 'dtli', 'deleted-upstream.html'), '<html>');
}

function run(f, rtTo = `file://${f.rtOrigin}`, env = {}) {
  return spawnSync('bash', [path.join(f.proj, 'scripts/setup-local-data.sh'), '--all'], {
    cwd: f.home,
    encoding: 'utf8',
    timeout: 180000,
    env: {
      ...process.env, HOME: f.home, REVIEW_TEXTS_TOKEN: TOKEN, GH_TOKEN: '', CLAUDE_CODE_REMOTE: env.CLAUDE_CODE_REMOTE ?? 'true', CI: env.CI ?? '', REVIEW_TEXTS_SOURCE: '',
      GIT_CONFIG_COUNT: '3',
      GIT_CONFIG_KEY_0: `url.${f.coreOrigin}.insteadOf`, GIT_CONFIG_VALUE_0: CORE_URL,
      GIT_CONFIG_KEY_1: `url.${path.join(f.tmp, 'dead.git')}.insteadOf`, GIT_CONFIG_VALUE_1: CORE_PLAIN,
      GIT_CONFIG_KEY_2: `url.${rtTo}.insteadOf`, GIT_CONFIG_VALUE_2: RT_URL,
    },
  });
}

function upstreamLists(f) {
  const clone = path.join(f.tmp, 'upstream-view');
  git(f.tmp, 'clone', '-q', f.rtOrigin, clone);
  fs.rmSync(path.join(clone, '.git'), { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  const aa = listFiles(path.join(clone, 'aggregator-archive'));
  fs.rmSync(path.join(clone, 'aggregator-archive'), { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  return { rt: listFiles(clone), aa };
}

const outOf = (r) => `status ${r.status}\n${r.stdout.slice(-1500)}\n${r.stderr.slice(-800)}`;

test('plain directories: review-texts and aggregator-archive mirror the clone, stale files removed', (t) => {
  const f = fixture(t);
  const rtDir = path.join(f.data, 'review-texts');
  const aaDir = path.join(f.data, 'aggregator-archive');
  seedStale(rtDir, aaDir);
  const r = run(f);
  assert.equal(r.status, 0, outOf(r));
  const up = upstreamLists(f);
  assert.deepEqual(listFiles(rtDir), up.rt, 'data/review-texts mirrors the clone exactly');
  assert.deepEqual(listFiles(aaDir), up.aa, 'data/aggregator-archive mirrors the clone exactly');
  const raize = fs.readdirSync(path.join(rtDir, 'the-lion-king-1997')).filter((n) => n.startsWith('jasonraize--'));
  assert.deepEqual(raize, ['jasonraize--nelson-pressley.json'], 'orphaned jasonraize rows removed');
  assert.ok(!fs.existsSync(path.join(aaDir, 'dtli', 'deleted-upstream.html')));
  assert.ok(fs.existsSync(path.join(rtDir, '.review-texts-sha')), 'copy still stamped with its commit');
  assert.deepEqual(fs.readdirSync(f.data).filter((n) => /\.(new|old)\./.test(n)), [], 'no swap leftovers');
});

test('symlinked review-texts (not a checkout) is mirrored in place, link kept', (t) => {
  const f = fixture(t);
  const target = path.join(f.tmp, 'rt-target');
  const aaDir = path.join(f.data, 'aggregator-archive');
  seedStale(target, aaDir);
  fs.symlinkSync(target, path.join(f.data, 'review-texts'));
  const r = run(f);
  assert.equal(r.status, 0, outOf(r));
  assert.ok(fs.lstatSync(path.join(f.data, 'review-texts')).isSymbolicLink(), 'link left in place');
  const up = upstreamLists(f);
  assert.deepEqual(listFiles(target), up.rt);
  assert.ok(!fs.existsSync(path.join(target, 'gone-show')), 'directory emptied by pruning is removed');
});

test('a failed clone leaves both directories untouched (never emptied)', (t) => {
  const f = fixture(t);
  const rtDir = path.join(f.data, 'review-texts');
  const aaDir = path.join(f.data, 'aggregator-archive');
  seedStale(rtDir, aaDir);
  const before = { rt: listFiles(rtDir), aa: listFiles(aaDir) };
  const r = run(f, `file://${path.join(f.tmp, 'no-such-repo.git')}`);
  assert.notEqual(r.status, 0, 'setup fails loudly');
  assert.deepEqual(listFiles(rtDir), before.rt);
  assert.deepEqual(listFiles(aaDir), before.aa);
});

test('a clone that is too small to be real leaves review-texts untouched', (t) => {
  const f = fixture(t, { rtFiles: 5 });
  const rtDir = path.join(f.data, 'review-texts');
  const aaDir = path.join(f.data, 'aggregator-archive');
  seedStale(rtDir, aaDir);
  const before = listFiles(rtDir);
  const beforeAa = listFiles(aaDir);
  const r = run(f);
  assert.notEqual(r.status, 0, outOf(r));
  assert.match(r.stderr, /review-texts clone has only \d+ files matching \*\.json \(need 1000\)/);
  assert.deepEqual(listFiles(aaDir), beforeAa, 'archive not replaced by a clone that fails review-texts validation');
  assert.deepEqual(listFiles(rtDir), before);
});

test('mirror_dir refuses an empty or missing source and keeps the destination', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mirror-dir-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const dest = path.join(tmp, 'dest');
  write(path.join(dest, 'a.json'));
  fs.mkdirSync(path.join(tmp, 'empty'));
  const lib = path.join(ROOT, 'scripts/lib/mirror-dir.sh');
  for (const src of [path.join(tmp, 'empty'), path.join(tmp, 'missing')]) {
    const r = spawnSync('bash', ['-c', `. "${lib}"; mirror_dir "$1" "$2" 1 x`, '_', src, dest], { encoding: 'utf8' });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /left untouched/);
    assert.deepEqual(listFiles(dest), ['a.json']);
  }
});

test('a local machine (not cloud, not CI) never prunes aggregator-archive: unpushed pages survive', (t) => {
  const f = fixture(t);
  const rtDir = path.join(f.data, 'review-texts');
  const aaDir = path.join(f.data, 'aggregator-archive');
  seedStale(rtDir, aaDir);
  const r = run(f, undefined, { CLAUDE_CODE_REMOTE: '', CI: '' });
  assert.equal(r.status, 0, outOf(r));
  assert.ok(fs.existsSync(path.join(aaDir, 'dtli', 'deleted-upstream.html')), 'local-only archive page kept');
  assert.match(r.stdout, /aggregator-archive keeps 1 files not in the clone/);
});

test('mirror_dir counts only files matching the pattern', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mirror-dir-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const src = path.join(tmp, 'src');
  for (let i = 0; i < 5; i++) write(path.join(src, `f${i}.txt`));
  write(path.join(src, 'one.json'));
  const dest = path.join(tmp, 'dest');
  write(path.join(dest, 'keep.json'));
  const lib = path.join(ROOT, 'scripts/lib/mirror-dir.sh');
  const go = (min) => spawnSync('bash', ['-c', `. "${lib}"; mirror_dir "$1" "$2" ${min} x '*.json'`, '_', src, dest], { encoding: 'utf8' });
  assert.equal(go(2).status, 1, 'five .txt files do not count toward a *.json minimum');
  assert.deepEqual(listFiles(dest), ['keep.json']);
  assert.equal(go(1).status, 0);
  assert.deepEqual(listFiles(dest), listFiles(src));
});

test('a symlinked review-texts off cloud/CI is filled, never pruned (shared dir may hold unpushed reviews)', (t) => {
  const f = fixture(t);
  const target = path.join(f.tmp, 'rt-target');
  seedStale(target, path.join(f.data, 'aggregator-archive'));
  fs.symlinkSync(target, path.join(f.data, 'review-texts'));
  const r = run(f, undefined, { CLAUDE_CODE_REMOTE: '', CI: 'false' });
  assert.equal(r.status, 0, outOf(r));
  assert.ok(fs.existsSync(path.join(target, 'gone-show', 'old--critic.json')), 'local-only file kept');
  assert.ok(fs.existsSync(path.join(target, 'show-0', 'outlet-0--critic.json')), 'clone files copied in');
});

test('CI=true mirrors (GitHub Actions)', (t) => {
  const f = fixture(t);
  const aaDir = path.join(f.data, 'aggregator-archive');
  seedStale(path.join(f.data, 'review-texts'), aaDir);
  const r = run(f, undefined, { CLAUDE_CODE_REMOTE: '', CI: 'true' });
  assert.equal(r.status, 0, outOf(r));
  assert.ok(!fs.existsSync(path.join(aaDir, 'dtli', 'deleted-upstream.html')));
});

test('mirror_dir fails when a stale file cannot be removed', { skip: process.getuid?.() === 0 }, (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mirror-dir-'));
  t.after(() => { fs.chmodSync(path.join(tmp, 'target', 'locked'), 0o755); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
  const src = path.join(tmp, 'src');
  write(path.join(src, 'a.json'));
  write(path.join(tmp, 'target', 'locked', 'stale.json'));
  fs.chmodSync(path.join(tmp, 'target', 'locked'), 0o555);
  fs.symlinkSync(path.join(tmp, 'target'), path.join(tmp, 'dest'));
  const lib = path.join(ROOT, 'scripts/lib/mirror-dir.sh');
  const r = spawnSync('bash', ['-c', `. "${lib}"; mirror_dir "$1" "$2" 1 x`, '_', src, path.join(tmp, 'dest')], { encoding: 'utf8' });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /could not remove every x file/);
});
