// BRO-10037. These two tests write disposable repositories and run Git.
// Keep them in the regular suite, separate from the read-only early scans.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// Exercise the workflow's parsed patterns in Git itself. A string comparison
// alone cannot tell whether excluding a parent also hid an alert file.
function checkFiles(t, patterns, script) {
  const dir = mkdtempSync(path.join(tmpdir(), 'workflow-files-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const git = (args, input) => execFileSync('git', args, {
    cwd: dir, input, env: { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: '1' },
  });
  git(['init', '-q']);
  const keep = [
    'package.json', '.nvmrc', '.github/actions/notify-failure/action.yml',
    script, 'scripts/lib/owner-alert-router.js', 'src/lib/shared.ts', 'config/shared.json',
    'data/audit/alert-ledger.json', 'data/audit/alert-digest-queue.json',
    'data/audit/alert-router-attempts.jsonl', 'data/audit/owner-email-log.jsonl',
  ];
  const omit = ['public/images/example.png', 'data/archive/item.json', 'data/audit/history.jsonl'];
  for (const file of [...keep, ...omit]) {
    const dest = path.join(dir, file);
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, 'fixture');
  }
  git(['add', '--force', '--', ...keep, ...omit]);
  git(['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture']);
  git(['sparse-checkout', 'set', '--no-cone', '--stdin'], patterns);
  for (const file of keep) assert.ok(existsSync(path.join(dir, file)), 'missing ' + file);
  for (const file of omit) assert.ok(!existsSync(path.join(dir, file)), 'unexpected ' + file);
}

// BRO-10024. Both checks read the public tree. The failure action also
// loads scripts and alert state, so checking only the happy path can
// silently lose notifications. Keep the helper trees and only the alert state.
for (const [name, script] of [
  ['demo-alias-watchdog', 'scripts/lib/demo-pin.js'],
  ['guard-no-orphan-commit', 'scripts/check-orphan-commits.js'],
]) {
  test(name + ' keeps root files, code and alert records in order without bulky archives', (t) => {
    const file = path.join(ROOT, '.github/workflows', name + '.yml');
    const workflow = require('js-yaml').load(readFileSync(file, 'utf8'));
    const { steps } = workflow.jobs.check;
    const checkouts = steps.filter(s => s.uses?.startsWith('actions/checkout@'));
    // BRO-10272: the scheduled one carries the adjacent retry pair.
    assert.equal(checkouts.length, name === 'demo-alias-watchdog' ? 2 : 1);
    for (const [i, retry] of checkouts.entries()) {
      assert.equal(steps[i], retry);
      assert.deepEqual(retry.with, checkouts[0].with);
    }
    assert.equal(steps[0], checkouts[0]);
    assert.deepEqual(steps[0].with, {
      'sparse-checkout-cone-mode': false,
      'sparse-checkout': [
        '/*', '!/*/', '/.github/', '/scripts/', '/src/', '/config/',
        '/data/', '!/data/*', '/data/audit/', '!/data/audit/*',
        '/data/audit/alert-*', '/data/audit/owner-email-log.jsonl', '',
      ].join('\n'),
    });
    checkFiles(t, steps[0].with['sparse-checkout'], script);
    assert.ok(steps.some(s => s.run?.includes('node ' + script)));
    assert.ok(steps.some(s => s.uses === './.github/actions/notify-failure' && s.if === 'failure()'));
  });
}
