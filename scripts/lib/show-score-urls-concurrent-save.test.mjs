// BRO-10166 / BRO-10202: two overlapping Show Score runs must not undo each
// other's work in data/show-score-urls.json. Drives the real push-with-retry.sh
// against a local bare origin, as the Show Score workflows run it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const { explicitMergerFor } = require('./reconcile-merged-json.js');
const file = 'data/show-score-urls.json';
const doc = (shows, extra = {}) => ({ shows, ...extra });

test('two runs from one commit both push: links from both survive, deletes and edits from both hold', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ss-urls-push-'));
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GIT_|PUSH_|GITHUB_|CI$)/.test(k))),
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid',
    PUSH_SKIP_LEDGER: '1', PUSH_SKIP_FAILURE_LEDGER: '1', PUSH_API_FALLBACK_DISABLE: '1', PUSH_DEADLINE_SEC: '90',
    PUSH_FAILURE_LOG: join(dir, 'failures.jsonl'),
  };
  const git = (cwd, ...a) => execFileSync('git', a, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 });
  const write = (cwd, d) => writeFileSync(join(cwd, file), JSON.stringify(d, null, 2) + '\n'); // test-data-write-guard-allow: temp git repo fixture, not the real data dir
  try {
    const origin = join(dir, 'origin.git');
    git(dir, 'init', '-q', '--bare', '-b', 'main', origin);
    for (const [k, v] of [['gc.auto', '0'], ['maintenance.auto', 'false'], ['receive.autogc', 'false']]) git(origin, 'config', k, v);
    for (const name of ['first', 'second']) git(dir, 'clone', '-q', origin, name);
    const [first, second] = [join(dir, 'first'), join(dir, 'second')];
    for (const d of [first, second]) mkdirSync(join(d, 'data'), { recursive: true });
    write(first, doc({ alpha: 'u/a', dead: 'u/dead', moved: 'u/old', gone: 'u/gone' }));
    git(first, 'add', '-A'); git(first, 'commit', '-qm', 'base');
    git(first, 'push', '-q', 'origin', 'HEAD:main');
    git(second, 'pull', '-q', 'origin', 'main');

    // First run: unmaps `gone` as another production's page, replaces `moved`, adds two.
    write(first, doc({ alpha: 'u/a', dead: 'u/dead', moved: 'u/new', beta: 'u/b', gamma: 'u/g' },
      { _discoveryAttempts: { beta: 'x' }, _productionMismatch: { gone: 'u/gone' } }));
    git(first, 'commit', '-qam', 'first run');
    git(first, 'push', '-q', 'origin', 'HEAD:main');
    // Second run, same start: drops `dead`, adds two.
    write(second, doc({ alpha: 'u/a', moved: 'u/old', gone: 'u/gone', delta: 'u/d', epsilon: 'u/e' }, { _discoveryAttempts: { delta: 'y' } }));
    git(second, 'commit', '-qam', 'second run');

    const r = spawnSync('bash', [join(root, 'scripts/lib/push-with-retry.sh'), '3', 'main'], { cwd: second, env, encoding: 'utf8', timeout: 120000 });
    assert.equal(r.status, 0, `push-with-retry.sh failed:\n${r.stdout}\n${r.stderr}`);
    assert.deepEqual(JSON.parse(git(origin, 'show', `main:${file}`)), {
      shows: { alpha: 'u/a', moved: 'u/new', beta: 'u/b', gamma: 'u/g', delta: 'u/d', epsilon: 'u/e' },
      _discoveryAttempts: { beta: 'x', delta: 'y' },
      _productionMismatch: { gone: 'u/gone' },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('a key both runs changed stays as this run left it; without a base nothing is removed', () => {
  const { merge } = explicitMergerFor(file);
  const base = doc({ x: 'base' });
  assert.deepEqual(merge(doc({ x: 'ours' }), doc({}), base).merged, doc({ x: 'ours' }));
  assert.deepEqual(merge(doc({}), doc({ x: 'theirs' }), base).merged, doc({}));
  assert.deepEqual(merge(doc({ x: 'ours' }), doc({ x: 'theirs' }), base).merged, doc({ x: 'ours' }));
  assert.deepEqual(merge(base, doc({}), undefined).merged, base);
});

// A step that stages the link map must push through the helper that re-merges it.
test('every workflow step that stages show-score-urls.json pushes with push-with-retry.sh', () => {
  const dir = join(root, '.github/workflows');
  let checked = 0;
  for (const name of readdirSync(dir).filter((f) => /\.ya?ml$/.test(f))) {
    for (const step of readFileSync(join(dir, name), 'utf8').split(/^ {6}- /m)) {
      const code = step.replace(/^\s*#.*$/gm, '');
      if (!/git add [^\n]*data\/show-score-urls\.json/.test(code)) continue;
      checked++;
      assert.match(code, /push-with-retry\.sh/, `${name}: step "${step.split('\n')[0]}" must use push-with-retry.sh`);
      assert.doesNotMatch(code, /^[^\n]*\b(?:git|git_net \d+) push\b/m, `${name}: step "${step.split('\n')[0]}" has its own push`);
    }
  }
  assert.ok(checked >= 5, `expected the known Show Score steps, matched ${checked}`);
});
