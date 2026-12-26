// BRO-9005: a freeze commit with no readable ledger.json is a FAIL that names it (exit 1): never a tooling error
// (exit 2), and never silently skipped so an older freeze could stand in for it.
// The old ledgerAt wrapped git() in try/catch, but git() exits 2 on any failure, so the catch never ran.
// Runs the real script against a throwaway local "origin" holding one such commit.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../scripts/check-freeze-night.js');

test('a freeze commit without ledger.json fails the check instead of exiting as a tooling error', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'freeze-night-'));
  try {
    const g = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe', env: ENV });
    g(dir, 'init', '-q', '--bare', 'origin.git');
    const origin = path.join(dir, 'origin.git');
    for (const [k, v] of [['gc.auto', '0'], ['gc.autoDetach', 'false'], ['maintenance.auto', 'false'], ['receive.autogc', 'false']]) g(origin, 'config', k, v);
    const work = path.join(dir, 'work');
    fs.mkdirSync(work);
    g(work, 'init', '-q');
    g(work, 'checkout', '-q', '-b', 'automation-freeze-ledger');
    g(work, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'freeze done: 3 disabled, 0 failed');
    g(work, 'remote', 'add', 'origin', path.join(dir, 'origin.git'));
    g(work, 'push', '-q', 'origin', 'automation-freeze-ledger');
    const r = spawnSync('node', [SCRIPT, '--since=2026-01-01T00:00:00Z'], { cwd: work, encoding: 'utf8', env: ENV });
    assert.equal(r.status, 1, `expected FAIL exit 1, got ${r.status}: ${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /^FAIL:/);
    assert.match(r.stdout, /freeze commit\(s\) with no readable ledger\.json/, 'the unreadable freeze is named, not skipped');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
