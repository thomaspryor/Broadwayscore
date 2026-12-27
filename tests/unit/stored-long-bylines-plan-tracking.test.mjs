import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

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
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});
