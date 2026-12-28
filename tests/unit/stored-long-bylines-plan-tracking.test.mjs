import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// RULE21: the unattended runner stages with git add -A. The generator's
// force-add cannot work with its read-only Git index, so both reviewed plans
// must be discoverable under the repository's real ignore rules.
test('the runner can stage both byline backfill plans without admitting private data', () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'stored-byline-plans-'));
  const plans = ['data/pending-fixes/bro-9958.json', 'data/pending-fixes/bro-9958-b.json'];
  const privateFiles = ['data/pending-fixes/unreviewed.json', 'data/review-texts/show/outlet--critic.json'];
  try {
    fs.copyFileSync(new URL('../../.gitignore', import.meta.url), path.join(fixture, '.gitignore'));
    for (const file of [...plans, ...privateFiles]) {
      const dest = path.join(fixture, file);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, '{}\n');
    }
    const git = args => execFileSync('git', ['-c', 'core.excludesFile=/dev/null', ...args], {
      cwd: fixture, encoding: 'utf8',
      // A hook or CI runner can export these for its own repository.
      env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
    });
    git(['init', '--quiet']);
    const discoverable = git(['ls-files', '--others', '--exclude-standard']).trim().split('\n');
    for (const file of plans) assert.ok(discoverable.includes(file), `${file} would be omitted by git add -A`);
    for (const file of privateFiles) assert.ok(!discoverable.includes(file), `${file} must remain ignored`);
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

// RULE21: exercise the actual acceptance file in a fresh checkout shape. The
// plans are generated fixtures; no private review corpus is copied or linked.
test('the byline acceptance command runs without a private review checkout', () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'stored-byline-acceptance-'));
  try {
    fs.mkdirSync(path.join(fixture, 'tests/unit'), { recursive: true });
    fs.mkdirSync(path.join(fixture, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(fixture, 'data/pending-fixes'), { recursive: true });
    fs.symlinkSync(fileURLToPath(new URL('../../scripts/lib', import.meta.url)), path.join(fixture, 'scripts/lib'), 'dir');
    fs.writeFileSync(path.join(fixture, 'data/outlet-registry.json'), JSON.stringify({
      outlets: { 'fixture-gazette': { displayName: 'The Fixture Gazette', aliases: [] } },
    }));
    fs.writeFileSync(path.join(fixture, 'data/auto-critic-aliases.json'), '{}');
    const acceptance = 'tests/unit/stored-long-bylines-data.test.mjs';
    fs.copyFileSync(new URL('./stored-long-bylines-data.test.mjs', import.meta.url), path.join(fixture, acceptance));
    for (const [id, count] of [['bro-9958', 25], ['bro-9958-b', 8]]) {
      fs.writeFileSync(path.join(fixture, 'data/pending-fixes', `${id}.json`), JSON.stringify({
        issueNumber: id, planId: `fixture-${id}`, status: 'pending', createdAt: '2026-12-01T00:00:00Z',
        plan: { actions: Array.from({ length: count }, (_, i) => ({
          type: 'review-field-edit', file: `${id}-show-${i}/fixture-gazette--jane-doe-the-fixture-gazette.json`,
          field: 'criticName', oldValue: 'Jane Doe The Fixture Gazette', newValue: 'Jane Doe',
        })) },
      }));
    }
    // Keep the linked helpers' __dirname inside the fixture so registry reads
    // use the small catalog above, never the real checkout's data directory.
    const result = spawnSync(process.execPath, ['--preserve-symlinks', '--test', '--test-reporter=tap', acceptance], {
      cwd: fixture, encoding: 'utf8', timeout: 30_000,
      env: Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== 'NODE_TEST_CONTEXT')),
    });
    assert.equal(result.status, 0, `${result.error || ''}\n${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /# pass 2\b/);
    assert.match(result.stdout, /# skipped 0\b/);
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
