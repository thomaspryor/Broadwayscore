// BRO-4117: every com.broadwayscore / com.broadwayscorecard / com.bwsc job
// installed on the Mac must have its plist in scripts/launchd/ or be listed in
// config/mac-retired.json; otherwise a lost Mac loses the job with no way back.
// The live check only means something on the owner's Mac, so it skips anywhere
// without our jobs installed (CI, cloud): a pass there proves nothing about the
// Mac. The second test runs everywhere, over the real plist names. Between runs,
// untracked() in scripts/checkout-sync-post.js files a card for a new gap.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const { findUntrackedInstalled, committedPlists, readRetiredLabels } = require(path.join(ROOT, 'scripts/lib/mac-launchd-installer.js'));

// Run from a git hook, an inherited GIT_DIR would point these at another repo.
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
const run = (cmd, args, opts) => execFileSync(cmd, args, { ...opts, env });

const AGENTS_DIR = path.join(os.homedir(), 'Library', 'LaunchAgents');
const agentFiles = fs.existsSync(AGENTS_DIR) ? fs.readdirSync(AGENTS_DIR) : [];
const oursInstalled = findUntrackedInstalled({ agentFiles });

const inCheckout = run('git', ['ls-files', 'scripts/launchd/'], { cwd: ROOT, encoding: 'utf8' })
  .split('\n').filter((f) => f.endsWith('.plist')).map((f) => path.basename(f));
const retiredLabels = readRetiredLabels(path.join(ROOT, 'config', 'mac-retired.json'));

test('every installed job of ours is tracked in scripts/launchd/ or retired', { skip: oursInstalled.length === 0 && 'none of our launchd jobs installed here' }, () => {
  // origin/main too, so an old worktree does not fail over a job landed since.
  const repoFiles = [...inCheckout, ...committedPlists(ROOT, run)];
  assert.deepEqual(findUntrackedInstalled({ agentFiles, repoFiles, retiredLabels }), []);
});

test('dropping any one tracked plist is reported', () => {
  const labels = inCheckout.map((f) => f.slice(0, -'.plist'.length)).filter((l) => !retiredLabels.has(l));
  assert.ok(labels.length > 0);
  for (const label of labels) {
    const repoFiles = inCheckout.filter((f) => f !== `${label}.plist`);
    assert.deepEqual(findUntrackedInstalled({ agentFiles: inCheckout, repoFiles, retiredLabels }), [label]);
  }
});
