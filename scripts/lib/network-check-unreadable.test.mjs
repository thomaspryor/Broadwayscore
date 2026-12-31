// BRO-10167 class guard: an acceptance check that cannot READ its network source has no verdict.
// It must exit 3 (runVerify: 'unverifiable'), never 1 or 2, which the nightly recheck reads as
// "the fix broke" and reopens a finished card (BRO-10167, 10168, 10170, 8605, 8604, 7935).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.join(import.meta.dirname, '..', '..');
const { SAFE_CHECK_FORMS, isSafeCheckCommand } = require('./check-paths.js');
const { envCauseOf } = require('./check-env-cause.js');

const COMMANDS = {
  'scripts/lib/friction-card-resolution.js': ['--key=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'],
  'scripts/check-review-item-resolved.js': ['--issue-closed=1261', '--report-closed=1261'],
  'scripts/check-workflow-run-status.js': ['--workflow=test.yml --expect=success', '--workflow=test.yml --expect=success --job=lint'],
  'scripts/check-remote-branch-absent.js': ['--branch=land/x'],
  'scripts/check-jackals-off-upcoming.js': [''],
};
// Network readers in the safe forms that already get no verdict another way, and why.
const EXEMPT = {
  'scripts/ci-green-rate.js': 'its "gh api fetch failed" line is a credential-withheld cause in check-env-cause.js',
  'scripts/lib/ux-walkthrough-resolution.js': 'needs LINEAR_API_KEY, which checksEnv withholds: credential-withheld',
  'scripts/lib/inbox-review-resolution.js': 'needs LINEAR_API_KEY, which checksEnv withholds: credential-withheld',
  'scripts/lib/check-sb-credits.js': 'always exits 0',
  'scripts/model-quality-scorecard.js': 'a failed Linear read skips one metric; the verdict comes from local files',
  'scripts/press-night-record.js': 'the allowed --check form reads the committed record only',
  'scripts/produce-press-night-digest-snapshot.js': 'the allowed --check form reads local files only',
  'scripts/recurrence-detector.js': 'the allowed --check and --check-class forms read the committed snapshot',
  'scripts/audit-workflow-hygiene.js': 'no network: ls-remote is only in a printed hint',
};
const NETWORK_RE = /['"](?:gh|curl)['"]|\bfetch\(|ls-remote|https?\.(?:get|request)\(|linear-client/;

/** Run a check with every route to the network failing the way a rate-limited runner does. */
function runOffline(script, args, { httpStatus = 403 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unread-'));
  try {
    const bin = (name, msg, code) => fs.writeFileSync(path.join(dir, name), `#!/bin/sh\necho "${msg}" >&2\nexit ${code}\n`, { mode: 0o755 });
    bin('gh', 'To get started with GitHub CLI, please run:  gh auth login', 4);
    bin('curl', `curl: (22) The requested URL returned error: ${httpStatus}`, 22);
    bin('git', 'fatal: unable to access origin', 128);
    const stub = path.join(dir, 'stub.cjs');
    fs.writeFileSync(stub, `globalThis.fetch = async () => ({ ok: false, status: ${httpStatus}, json: async () => ({}), text: async () => '' });`);
    return spawnSync(process.execPath, ['-r', stub, path.join(ROOT, script), ...args.split(' ').filter(Boolean)], {
      cwd: ROOT, encoding: 'utf8', env: { PATH: `${dir}:${process.env.PATH}`, HOME: dir },
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

for (const [script, argLists] of Object.entries(COMMANDS)) {
  for (const args of argLists) {
    const cmd = `node ${script}${args ? ` ${args}` : ''}`;
    test(`unreadable source is exit 3, not a failure: ${cmd}`, () => {
      assert.equal(isSafeCheckCommand(cmd), true, 'still a safe-form command');
      const r = runOffline(script, args);
      assert.equal(r.status, 3, `${r.stdout}${r.stderr}`);
    });
  }
}

test('a definite "does not exist" from GitHub stays a failure', () => {
  assert.equal(runOffline('scripts/check-review-item-resolved.js', '--issue-closed=1261', { httpStatus: 404 }).status, 1);
  assert.equal(runOffline('scripts/check-workflow-run-status.js', '--workflow=test.yml --expect=success', { httpStatus: 404 }).status, 1);
});

test('every network-reading safe-form script is covered above, or exempt with a reason', () => {
  const named = new Set(SAFE_CHECK_FORMS.filter((f) => !f.sandbox)
    .flatMap((f) => [...f.re.source.matchAll(/scripts\\?\/((?:lib\\?\/)?[A-Za-z0-9_-]+)\\\.js/g)].map((m) => `scripts/${m[1].replace('\\', '')}.js`)));
  const network = [...named].filter((s) => fs.existsSync(path.join(ROOT, s)) && NETWORK_RE.test(fs.readFileSync(path.join(ROOT, s), 'utf8')));
  assert.ok(Object.keys(COMMANDS).every((s) => network.includes(s)), `the scan lost a known script: ${network.join(', ')}`);
  assert.deepEqual(network.filter((s) => !COMMANDS[s] && !EXEMPT[s]), [],
    'a new network check: exit 3 when its source cannot be read, then add it to COMMANDS');
});

test('the exemptions hold: those messages are already read as an environment cause', () => {
  assert.equal(envCauseOf('ci-green-rate: gh api fetch failed (rate-limited): x')?.key, 'credential-withheld');
  assert.equal(envCauseOf('FAIL inbox resolution: LINEAR_API_KEY not set in .env or environment')?.key, 'credential-withheld');
});
