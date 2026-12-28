// BRO-8670: `setup-local-data.sh --link-only` must not silently serve a core-data clone that is
// behind origin. A clean clone is fast-forwarded; one that cannot be (fetch skipped) prints STALE.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd, encoding: 'utf8' }).trim();

function fixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lo-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const origin = path.join(tmp, 'origin.git');
  const seed = path.join(tmp, 'seed');
  fs.mkdirSync(seed);
  git(seed, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(seed, 'shows.json'), '[]');
  git(seed, 'add', '.'); git(seed, 'commit', '-qm', 'one');
  git(tmp, 'clone', '-q', '--bare', seed, origin);
  const home = path.join(tmp, 'home');
  fs.mkdirSync(home);
  git(tmp, 'clone', '-q', origin, path.join(home, 'broadway-scorecard-data'));
  fs.writeFileSync(path.join(seed, 'shows.json'), '[1]');
  git(seed, 'commit', '-qam', 'two'); git(seed, 'push', '-q', origin, 'HEAD:main');
  return { tmp, home, clone: path.join(home, 'broadway-scorecard-data'), tip: git(seed, 'rev-parse', 'HEAD') };
}
// Run a COPY of the script in a throwaway project dir so a fixture run can never write into this checkout's data/.
function projectCopy(home) {
  const proj = path.join(home, 'proj');
  fs.mkdirSync(path.join(proj, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(proj, 'data'), { recursive: true });
  fs.cpSync(path.join(ROOT, 'scripts/lib'), path.join(proj, 'scripts/lib'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'scripts/setup-local-data.sh'), path.join(proj, 'scripts/setup-local-data.sh'));
  return proj;
}
const run = (home, env = {}) => spawnSync('bash', [path.join(projectCopy(home), 'scripts/setup-local-data.sh'), '--link-only'], {
  cwd: home, env: { ...process.env, HOME: home, REVIEW_TEXTS_TOKEN: '', GH_TOKEN: '', ...env }, encoding: 'utf8', timeout: 120000,
});

test('link-only fast-forwards a clean clone that is behind origin', (t) => {
  const f = fixture(t);
  const out = run(f.home);
  assert.equal(git(f.clone, 'rev-parse', 'HEAD'), f.tip, `clone fast-forwarded\n${out.stdout.slice(-600)}`);
  assert.doesNotMatch(out.stdout, /STALE:/);
});

test('link-only prints STALE when the clone is behind origin and the fetch is skipped', (t) => {
  const f = fixture(t);
  git(f.clone, 'fetch', '-q', 'origin', 'main');
  const out = run(f.home, { LINK_ONLY_NO_FETCH: '1' });
  assert.match(out.stdout, /STALE: core-data clone/);
  assert.notEqual(git(f.clone, 'rev-parse', 'HEAD'), f.tip);
});

test('link-only leaves a dirty clone alone (no fast-forward)', (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.clone, 'shows.json'), 'local edit');
  run(f.home);
  assert.notEqual(git(f.clone, 'rev-parse', 'HEAD'), f.tip);
  assert.equal(fs.readFileSync(path.join(f.clone, 'shows.json'), 'utf8'), 'local edit');
});

test('link-only refreshes a clean depth-1 (cloud-style) clone, where ff-only cannot prove ancestry', (t) => {
  const f = fixture(t);
  fs.rmSync(f.clone, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  // The fixture pushed commit two after the clone; a fresh shallow clone of one commit back is not possible, so
  // shallow-clone now, then advance origin once more.
  git(f.tmp, 'clone', '-q', '--depth', '1', `file://${path.join(f.tmp, 'origin.git')}`, f.clone);
  const seed = path.join(f.tmp, 'seed');
  fs.writeFileSync(path.join(seed, 'shows.json'), '[2]');
  git(seed, 'commit', '-qam', 'three'); git(seed, 'push', '-q', path.join(f.tmp, 'origin.git'), 'HEAD:main');
  const tip = git(seed, 'rev-parse', 'HEAD');
  const out = run(f.home);
  assert.equal(git(f.clone, 'rev-parse', 'HEAD'), tip, out.stdout.slice(-500));
  assert.doesNotMatch(out.stdout, /STALE:/);
});

// BRO-10054: multi-repo cloud sessions attach the data repo beside the main checkout, not in HOME.
test('link-only uses the attached clone beside the main checkout when HOME has none', (t) => {
  const f = fixture(t);
  const attached = path.join(f.tmp, 'broadway-scorecard-data');
  fs.renameSync(f.clone, attached);
  const proj = projectCopy(f.tmp);
  git(proj, 'init', '-q');
  const out = spawnSync('bash', [path.join(proj, 'scripts/setup-local-data.sh'), '--link-only'], {
    cwd: proj, env: { ...process.env, HOME: f.home, REVIEW_TEXTS_TOKEN: '', GH_TOKEN: '' }, encoding: 'utf8', timeout: 120000,
  });
  assert.match(out.stdout, /using the attached clone/, out.stdout.slice(-600));
  assert.equal(fs.realpathSync(f.clone), fs.realpathSync(attached));
  assert.ok(fs.existsSync(path.join(proj, 'data', 'shows.json')), 'core data linked into the project');
});
