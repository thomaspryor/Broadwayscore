import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
const require = createRequire(import.meta.url);
const { hasSkipCiMarker, neutralizeSkipCiMarkers, ensureTipStartsCi } = require('./skip-ci-marker.js');

test('runner commit messages neutralize every marker in subject and body', () => {
  for (const message of [
    'fix(BRO-8237): Land push with [skip ci] in the commit message never starts land.yml',
    'feat: [CI SKIP] and [no ci]\n\nskip-checks: true',
    'fix: [skip [no ci]ci] and [skip actions] [actions skip]',
    'fix: ordinary title\n\nordinary body',
  ]) {
    const result = neutralizeSkipCiMarkers(message);
    assert.equal(hasSkipCiMarker(result), false, result);
    if (!hasSkipCiMarker(message)) assert.equal(result, message);
  }
});

test('runner sanitizes the final message for both commit paths', () => {
  const source = readFileSync(new URL('../codex/daily-runner.js', import.meta.url), 'utf8');
  assert.match(source, /neutralizeSkipCiMarkers\(message \|\| `fix\(/);
  assert.match(source, /commitAttempt\(card, 1, `feat\(codex-pr-/);
});

test('a self-made commit with a marker gets a clean trigger commit on top', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'skip-tip-'));
  const git = (argv) => execFileSync('git', ['-C', dir, ...argv], { encoding: 'utf8' }).trim();
  const who = ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false'];
  try {
    git(['init', '-q']);
    git([...who, 'commit', '--allow-empty', '-q', '-m', 'fix: thing [skip ci]']);
    const first = git(['rev-parse', 'HEAD']);
    assert.equal(ensureTipStartsCi(git, who), true);
    assert.equal(git(['rev-parse', 'HEAD~1']), first);
    assert.equal(hasSkipCiMarker(git(['log', '-1', '--format=%B'])), false);
    assert.equal(ensureTipStartsCi(git, who), false);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
