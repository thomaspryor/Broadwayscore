// BRO-10081: main renamed a review file this run edited, and this run already
// held an identical copy at the new path. git wrote nested conflict markers
// into that copy and called the merge clean, so the review was published
// unreadable (Mother of Him, 2026-12-27). Runs the action's real script against
// a local bare origin (harness as in push-review-texts-owed-commits.test.mjs).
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
const SCRIPT = step.run.split('\n').filter((l) => !l.includes('opening-night-lease.js')).join('\n');
const OLD = 'show-a/tribune--unknown.json';
const NEW = 'show-a/tribune--levy.json';
const TOKEN = 'test-token';
const URL_IN_ACTION = `https://x-access-token:${TOKEN}@github.com/thomaspryor/broadway-review-texts.git`;
const CLEAN_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_(DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|COMMON_DIR|PREFIX)$/.test(k)));
const git = (cwd, ...a) => execFileSync('git', a, { cwd, env: CLEAN_ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
// Long shared body so git pairs the two paths as a rename.
const review = (extra) => JSON.stringify({ showId: 'show-a', url: 'https://example.test/levy', fullText: 'word '.repeat(300), ingestOrigin: 'manual', ...extra }, null, 2) + '\n';

function setup() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'push-rt-collide-'));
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
  fs.writeFileSync(path.join(seed, OLD), review({}));
  git(seed, 'add', '-A'); git(seed, 'commit', '-qm', 'base'); git(seed, 'push', '-q', 'origin', 'HEAD:main');
  git(tmp, 'clone', '-q', '--depth', '1', '--branch', 'main', `file://${origin}`, rt);
  git(rt, 'config', 'user.email', 't@t'); git(rt, 'config', 'user.name', 't');
  const out = path.join(tmp, 'gh-output');
  fs.writeFileSync(out, '');
  // BRO-7948: a private RUNNER_TEMP, so a pushed marker left in the job's
  // temp dir cannot satisfy the pushed=true assertion below, and this run's
  // pushed-files list stays out of it.
  const runnerTemp = path.join(tmp, 'runner-temp');
  fs.mkdirSync(runnerTemp);
  return { tmp, origin, ws, rt, out, seed, runnerTemp };
}

function runAction({ ws, rt, out, origin, runnerTemp }) {
  return spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', SCRIPT], {
    cwd: rt, encoding: 'utf8', timeout: 170000,
    env: {
      ...CLEAN_ENV, GITHUB_WORKSPACE: ws, GITHUB_OUTPUT: out, RUNNER_TEMP: runnerTemp, REVIEW_TEXTS_TOKEN: TOKEN, COMMIT_MSG: 'data: final',
      GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.file://${origin}.insteadOf`, GIT_CONFIG_VALUE_0: URL_IN_ACTION,
    },
  });
}


const NAMED = review({ criticEnrichedFrom: 'byline' });
function mainRenames(s, content = NAMED) {
  git(s.seed, 'rm', '-q', OLD);
  fs.writeFileSync(path.join(s.seed, NEW), content);
  git(s.seed, 'add', '-A'); git(s.seed, 'commit', '-qm', 'main renames'); git(s.seed, 'push', '-q', 'origin', 'HEAD:main');
}
const cleanup = (s) => fs.rmSync(s.tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });

// checkpoint: the job commit is replayed by the pre-stage pull. push loop: main
// renames after that pull (post-commit hook), so only the loop's rebase sees it.
for (const mode of ['checkpoint commit', 'push loop']) {
  test(`a rename collision keeps main's review, the job's edit to it and the rest of the update (${mode})`, { timeout: 180000 }, () => {
    const s = setup();
    try {
      fs.writeFileSync(path.join(s.rt, OLD), review({ contentTierReason: 'job edit' }));
      fs.writeFileSync(path.join(s.rt, NEW), NAMED);
      if (mode === 'checkpoint commit') {
        git(s.rt, 'add', '-A'); git(s.rt, 'commit', '-qm', 'job commit');
        mainRenames(s);
        fs.writeFileSync(path.join(s.rt, 'show-a', 'one.json'), '{"a":2}\n');
      } else {
        git(s.seed, 'rm', '-q', OLD);
        fs.writeFileSync(path.join(s.seed, NEW), NAMED);
        git(s.seed, 'add', '-A'); git(s.seed, 'commit', '-qm', 'main renames');
        const hook = path.join(s.rt, '.git', 'hooks', 'post-commit');
        fs.mkdirSync(path.dirname(hook), { recursive: true });
        fs.writeFileSync(hook, `#!/bin/sh\nrm -f "$0"\nenv -u GIT_DIR -u GIT_INDEX_FILE -u GIT_WORK_TREE git -C '${s.seed}' push -q origin HEAD:main\n`, { mode: 0o755 });
      }
      fs.writeFileSync(path.join(s.rt, 'show-a', 'two.json'), '{"b":2}\n');
      const r = runAction(s);
      assert.equal(r.status, 0, r.stdout.slice(-3000) + r.stderr.slice(-3000));
      assert.match(r.stdout, /rebuilt from main's copy plus this run's edits/, 'the collision really happened');
      const published = JSON.parse(git(s.origin, 'show', `main:${NEW}`));
      assert.deepEqual(published, { ...JSON.parse(NAMED), contentTierReason: 'job edit' });
      assert.throws(() => git(s.origin, 'show', `main:${OLD}`), 'the old name stays gone');
      assert.equal(git(s.origin, 'show', 'main:show-a/two.json'), '{"b":2}');
      if (mode === 'checkpoint commit') assert.equal(git(s.origin, 'show', 'main:show-a/one.json'), '{"a":2}');
    } finally { cleanup(s); }
  });
}

test('a broken file that main does not also hold still blocks the push', { timeout: 180000 }, () => {
  const s = setup();
  try {
    fs.writeFileSync(path.join(s.rt, NEW), '<<<<<<<< HEAD\n{}\n');
    git(s.rt, 'add', '-A'); git(s.rt, 'commit', '-qm', 'bad checkpoint');
    const before = git(s.origin, 'rev-parse', 'main');
    const r = runAction(s);
    assert.notEqual(r.status, 0);
    assert.equal(git(s.origin, 'rev-parse', 'main'), before);
  } finally { cleanup(s); }
});
