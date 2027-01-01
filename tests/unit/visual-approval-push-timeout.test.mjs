import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const childProcess = require('node:child_process');
const original = childProcess.execFileSync;
const calls = [];
childProcess.execFileSync = (command, args, options) => {
  calls.push({ command, args, options });
  return 'ok\n';
};
const { git } = require('../../scripts/lib/visual-approval.js');
childProcess.execFileSync = original;

test('visual approval pushes have a longer bounded timeout', () => {
  for (const args of [
    ['push', '--force', 'origin', 'sha:refs/heads/visual-hold/bro-1'],
    ['push', '--force', 'origin', 'sha:refs/heads/visual-evidence/bro-1'],
    ['push', '--no-verify', 'origin', 'HEAD:refs/heads/parked/test'],
  ]) {
    assert.equal(git(args), 'ok');
    assert.equal(calls.at(-1).options.timeout, 600000);
  }
});

test('other git commands keep their existing timeout and explicit overrides work', () => {
  git(['diff', '--binary', 'main...HEAD']);
  assert.equal(calls.at(-1).options.timeout, 120000);
  git(['push', 'origin', 'HEAD:refs/heads/test'], { timeout: 5000 });
  assert.equal(calls.at(-1).options.timeout, 5000);
});
