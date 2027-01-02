// BRO-10581: a Mac-only health check run in a cloud session queued a false alarm for the owner's digest.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const { exitOffMac } = require('./mac-only-check.js');

// Every check-*.js a launchd job runs that can alert the owner.
const PLISTS = path.join(ROOT, 'scripts', 'launchd');
const launchdChecks = [...new Set(fs.readdirSync(PLISTS).filter((f) => f.endsWith('.plist'))
  .flatMap((f) => fs.readFileSync(path.join(PLISTS, f), 'utf8').match(/scripts\/check-[a-z0-9-]+\.js/g) || []))]
  .filter((f) => fs.existsSync(path.join(ROOT, f)));
const alerts = (src) => /routeAlert|runReachabilityCheck/.test(src);

test('every launchd health check that can alert the owner refuses to run off the Mac, before anything else', () => {
  const found = launchdChecks.filter((f) => alerts(fs.readFileSync(path.join(ROOT, f), 'utf8')));
  assert.ok(found.includes('scripts/check-hook-liveness.js'), `the scan finds the known case (found ${found.join(', ')})`);
  for (const f of found) {
    const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
    const guard = src.indexOf("require('./lib/mac-only-check').exitOffMac(module)");
    assert.ok(guard > 0, `${f} runs on the Mac only: call exitOffMac(module) first, or it queues false alarms from cloud sessions`);
    const firstLoad = src.indexOf("require('./lib/load-env");
    assert.ok(firstLoad < 0 || guard < firstLoad, `${f}: exitOffMac must come before load-env and any check`);
  }
});

test('run directly off the Mac: exit 3, says nothing was checked', { skip: process.platform === 'darwin' }, () => {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'check-hook-liveness.js')], { encoding: 'utf8', timeout: 30000 });
  assert.equal(r.status, 3);
  assert.match(r.stderr, /not a Mac, nothing checked and no alert sent/);
  assert.doesNotMatch(r.stdout, /FAIL/);
});

test('does nothing when required by another file', () => {
  const calls = [];
  const opts = { exit: (c) => calls.push(c), log: () => {} };
  assert.equal(exitOffMac({ filename: '/x/check.js' }, { ...opts, platform: 'linux' }), false, 'not the main script');
  assert.deepEqual(calls, []);
});
