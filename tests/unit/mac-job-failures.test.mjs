// BRO-10500: a launchd job whose last run failed must reach the owner digest and then a card.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const { makeTmpDir } = require('../../scripts/lib/tmpdir-for-tests.js');
const ROOT = path.resolve(import.meta.dirname, '..', '..');
const { classifyJobs, failureAlert, conditionKey, SELF_REPORTED_EXITS } = require('../../scripts/lib/mac-job-failures.js');

// The shape seen on the Mac on 2027-01-01.
const LIST = [
  'PID\tStatus\tLabel',
  '-\t1\tcom.broadwayscore.gap-recovery-nightly',
  '-\t1\tcom.broadwayscore.wsj-cookie-refresh',
  '-\t0\tcom.broadwayscore.worktree-gc',
  '812\t-15\tcom.broadwayscore.runner-heartbeat',
  '-\t-9\tcom.broadwayscore.disk-keeper',
  '-\t3\tcom.broadwayscore.cookie-renew',
  '-\t78\tcom.apple.something',
].join('\n');

test('only our finished jobs count; running, foreign and self-reported exits do not', () => {
  const r = classifyJobs(LIST);
  assert.deepEqual(r.failed, [
    { label: 'com.broadwayscore.gap-recovery-nightly', status: 1 },
    { label: 'com.broadwayscore.wsj-cookie-refresh', status: 1 },
    { label: 'com.broadwayscore.disk-keeper', status: -9 },
  ]);
  assert.deepEqual(r.healthy, ['com.broadwayscore.worktree-gc']);
  assert.deepEqual(classifyJobs(''), { failed: [], healthy: [] });
});

test('jobs that report their own exit 1 do call the alert router', () => {
  const script = { 'claude-auth-health': 'check-claude-auth-health', 'hook-liveness': 'check-hook-liveness', 'infra-gate-registration': 'check-infra-gate-registration', 'morning-digest': 'send-morning-digest', 'worktree-gc-freshness': 'check-worktree-gc-freshness', 'xcode-toolchain': 'check-xcode-toolchain', 'cookie-renew': 'renew-cookies' };
  for (const label of Object.keys(SELF_REPORTED_EXITS)) {
    const src = fs.readFileSync(path.join(ROOT, 'scripts', `${script[label.split('.').pop()]}.js`), 'utf8');
    assert.match(src, /routeAlert|sendAlert/, label);
  }
});

test('the alert waits for a card but is keyed per job', () => {
  const a = failureAlert({ label: 'com.broadwayscore.disk-keeper', status: -9 });
  assert.equal(a.conditionKey, conditionKey('com.broadwayscore.disk-keeper'));
  assert.ok(a.deferFilingHours > 24);
  assert.match(a.description, /signal 9/);
});

test('every committed launchd job is one the watcher recognises', () => {
  const dir = path.join(ROOT, 'scripts', 'launchd');
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.plist'))) {
    const label = f.replace(/\.plist$/, '');
    assert.equal(classifyJobs(`-\t2\t${label}`).failed.length, 1, `${label} could fail unseen`);
  }
});

test('checkout-sync-post runs it: a failed job lands in the digest and a good run clears it', (t) => {
  const tmp = makeTmpDir(t, 'mac-jobs-');
  const bin = path.join(tmp, 'bin');
  fs.mkdirSync(bin);
  const list = path.join(tmp, 'list.txt');
  fs.writeFileSync(path.join(bin, 'launchctl'), `#!/bin/sh\nif [ "$1" = list ]; then cat "${list}"; else echo "\tlast exit code = $(cat "${list}.exit")"; fi\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const ledger = path.join(tmp, 'ledger.json');
  const queue = path.join(tmp, 'queue.json');
  const run = (status, exit = String(status)) => {
    fs.writeFileSync(`${list}.exit`, exit);
    fs.writeFileSync(list, `PID\tStatus\tLabel\n-\t${status}\tcom.broadwayscore.worktree-gc\n`);
    return execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'checkout-sync-post.js'), '--no-heartbeat'], {
      encoding: 'utf8',
      // HOME without Library/LaunchAgents: the install and retire steps have nothing to touch.
      env: { ...process.env, HOME: tmp, PATH: `${bin}:${process.env.PATH}`, ALERT_LEDGER_PATH: ledger, ALERT_DIGEST_QUEUE_PATH: queue, LINEAR_API_KEY: '' },
    });
  };
  const key = conditionKey('com.broadwayscore.worktree-gc');
  const row = () => JSON.parse(fs.readFileSync(ledger, 'utf8')).conditions[key];
  const out = run(1);
  assert.match(out, /1 failed: com\.broadwayscore\.worktree-gc \(1\)/);
  assert.equal(row()?.status, 'open', out);
  assert.match(fs.readFileSync(queue, 'utf8'), /worktree-gc failed on its last run/);
  run(0, '(never exited)');
  assert.equal(row().status, 'open', 'a reboot is not a good run');
  run(0);
  assert.equal(row().status, 'resolved');
});
