/**
 * BRO-8913: the land gauntlet must run the same code-path secret scan as gitleaks.yml.
 *
 * 2026-12-12..14: a fake token ('ghp_SECRET123') in scripts/weekly-review-sheet.test.mjs landed
 * through the gauntlet and turned Secret Scan red on every main push (19 of 19 overnight 12-13),
 * because the only gitleaks check ran AFTER the push. These tests pin:
 *   1. gitleaks.yml and land-gauntlet.sh both call scripts/lib/gitleaks-code-paths.sh;
 *   2. every land.yml job that installs actionlint for the gauntlet also installs gitleaks;
 *   3. the real script exits 1 on a planted fake token and 0 on a clean tree;
 *   4. the live repo's code paths are clean (the 12-12 regression fails here).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const { makeTmpDir } = createRequire(import.meta.url)('../../scripts/lib/tmpdir-for-tests.js');
const SCRIPT = path.join(ROOT, 'scripts', 'lib', 'gitleaks-code-paths.sh');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const hasGitleaks = spawnSync('gitleaks', ['version'], { encoding: 'utf8' }).status === 0;

test('gitleaks.yml and the land gauntlet run the same scan script', () => {
  const live = (t) => t.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
  assert.match(live(read('.github/workflows/gitleaks.yml')), /bash scripts\/lib\/gitleaks-code-paths\.sh/);
  assert.match(live(read('scripts/lib/land-gauntlet.sh')), /bash scripts\/lib\/gitleaks-code-paths\.sh --json-dir/);
  assert.match(live(read('scripts/lib/land-gauntlet.sh')), /^\s+gitleaks_gate$/m, 'gitleaks_gate is defined but never called');
});

test('every land.yml job that installs actionlint also installs gitleaks', () => {
  const yml = read('.github/workflows/land.yml');
  const actionlint = (yml.match(/install-release-binary\.sh rhysd\/actionlint/g) || []).length;
  const gitleaks = (yml.match(/install-release-binary\.sh gitleaks\/gitleaks/g) || []).length;
  assert.ok(actionlint >= 1, 'land.yml no longer installs actionlint; re-check where the gauntlet runs');
  assert.equal(gitleaks, actionlint, 'a gauntlet job without gitleaks skips the secret scan');
  // A failed install must fail the job, not leave both gauntlet runs equally scanner-less.
  for (const m of yml.matchAll(/- name: Install gitleaks\n((?:        .*\n)+)/g)) {
    assert.doesNotMatch(m[1], /continue-on-error/);
  }
});

function fixtureTree(t, content) {
  const dir = makeTmpDir(t, 'gitleaks-gate-');
  fs.copyFileSync(path.join(ROOT, '.gitleaks.toml'), path.join(dir, '.gitleaks.toml'));
  fs.mkdirSync(path.join(dir, 'scripts'));
  fs.writeFileSync(path.join(dir, 'scripts', 'thing.test.mjs'), content);
  return dir;
}
const run = (cwd) => spawnSync('bash', [SCRIPT], { cwd, encoding: 'utf8' });

test('the scan refuses a fake token literal in a scripts/ test', { skip: !hasGitleaks && 'gitleaks not installed' }, (t) => {
  // The exact shape that landed on 2026-12-12; built here at runtime so this file stays clean.
  const literal = `  const token = '${['ghp', 'SECRET123'].join('_')}';\n`;
  const r = run(fixtureTree(t, `test('x', () => {\n${literal}});\n`));
  assert.equal(r.status, 1, r.stdout + r.stderr);
});

test('the scan passes the runtime-built form', { skip: !hasGitleaks && 'gitleaks not installed' }, (t) => {
  const r = run(fixtureTree(t, "test('x', () => {\n  const token = ['ghp', 'SECRET123'].join('_');\n});\n"));
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test('the live repo code paths are clean', { skip: !hasGitleaks && 'gitleaks not installed' }, () => {
  const r = run(ROOT);
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test('missing gitleaks is exit 2 (the gauntlet treats it as skip locally, failure in CI)', (t) => {
  // PATH = an empty dir, so a gitleaks in /usr/bin (Linux containers) is not found either.
  const empty = makeTmpDir(t, 'no-gitleaks-');
  const r = spawnSync('/bin/bash', [SCRIPT], { cwd: ROOT, encoding: 'utf8', env: { PATH: empty } });
  assert.equal(r.status, 2, r.stdout + r.stderr);
});
