// BRO-10581: a Mac-only health check run in a cloud session queued a false alarm for the owner's digest.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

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
    const guard = src.indexOf("require('./lib/mac-only-check').exitOffMac(module");
    assert.ok(guard > 0, `${f} runs on the Mac only: call exitOffMac(module) first, or it queues false alarms from cloud sessions`);
    const firstLoad = src.indexOf("require('./lib/load-env");
    assert.ok(firstLoad < 0 || guard < firstLoad, `${f}: exitOffMac must come before load-env and any check`);
  }
});

// A temp HOME and the kill switches keep a broken guard from paging anyone: the script then exits some other code.
const SAFE_ENV = { ...process.env, HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'mac-only-')), DISPATCH_WATCHDOG_DISABLED: '1', BSC_JOB_MEMORY_CAP_OFF: '1' };
const run = (...args) => spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', timeout: 30000, env: SAFE_ENV });

test('run directly off the Mac: every one exits 3 and says nothing was checked', { skip: process.platform === 'darwin' }, () => {
  const guarded = launchdChecks.filter((f) => fs.readFileSync(path.join(ROOT, f), 'utf8').includes('exitOffMac(module'));
  assert.ok(guarded.length >= 6, `found ${guarded.length}`);
  for (const args of [...guarded.map((f) => [f]), ['scripts/dispatch-watchdog.js', '--health']]) {
    const r = run(...args);
    assert.equal(r.status, 3, `${args.join(' ')}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /not a Mac, nothing checked and no alert sent/);
  }
});

test('--help still prints usage off the Mac for the scripts that have their own help', () => {
  const withHelp = launchdChecks.filter((f) => {
    const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
    return src.includes('exitOffMac(module') && /hasHelpFlag\(|'--help'/.test(src);
  });
  assert.ok(withHelp.length >= 3, `found ${withHelp.join(', ')}`);
  for (const f of withHelp) {
    const r = run(f, '--help');
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.trim(), `${f} prints usage`);
  }
});

test('the watchdog health mode is guarded before its first check', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'dispatch-watchdog.js'), 'utf8');
  const branch = src.slice(src.indexOf("if (argv.includes('--health')) {"));
  assert.ok(branch.indexOf('exitOffMac(module)') > 0 && branch.indexOf('exitOffMac(module)') < branch.indexOf('checkMemoryCapLiveness('));
});

test('as the main script: the check carries on on the Mac and stops elsewhere; required files are never stopped', () => {
  const probe = (platform, opts, argv, mod = 'module') => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mac-only-'));
    const file = path.join(dir, 'probe.js');
    fs.writeFileSync(file, `require(${JSON.stringify(path.join(ROOT, 'scripts/lib/mac-only-check.js'))}).exitOffMac(${mod}, { platform: '${platform}', ...${JSON.stringify(opts)} }); console.log('ran');`);
    const r = run(file, ...argv);
    fs.rmSync(dir, { recursive: true });
    return [r.status, r.stdout.trim()];
  };
  assert.deepEqual(probe('darwin', {}, []), [0, 'ran']);
  assert.deepEqual(probe('linux', {}, []), [3, '']);
  assert.deepEqual(probe('linux', {}, ['--help']), [3, ''], 'no help of its own: --help would run the real check');
  assert.deepEqual(probe('linux', { ownHelp: true }, ['--help']), [0, 'ran']);
  assert.deepEqual(probe('linux', {}, [], "{ filename: 'other.js' }"), [0, 'ran']);
});
