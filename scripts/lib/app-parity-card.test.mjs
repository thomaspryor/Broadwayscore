import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const ap = require('./app-parity.js');
const { evaluateVerifiability } = require('./verify-gate.js');

const group = { key: 'BRO-9475', files: ['src/components/ScoreBadge.tsx'], commits: [{ sha: 'abcdef1234567', subject: 'Show score panels' }] };

test('a filed parity card carries a safe-form VERIFY the pickers can run', () => {
  const notes = ap.cardNotes(group);
  const v = evaluateVerifiability(notes);
  assert.equal(v.cmd, 'node scripts/check-app-parity-resolved.js --key=BRO9475');
});

test('appCommitsResolve needs the exact marker in an app commit message', () => {
  assert.equal(ap.appCommitsResolve(['Port score panels\n\nAPP-PARITY-WEB BRO9475'], 'BRO-9475'), true);
  assert.equal(ap.appCommitsResolve(['APP-PARITY-WEB BRO94751'], 'BRO-9475'), false);
  assert.equal(ap.appCommitsResolve([], 'BRO-9475'), false);
});

test('card notes tell the worker to put the marker in the app commit', () => {
  assert.match(ap.cardNotes(group), /APP-PARITY-WEB BRO9475/);
});

test('a hyphenated marker in an app commit still resolves the card', () => {
  assert.equal(ap.appCommitsResolve(['APP-PARITY-WEB BRO-9475'], 'BRO-9475'), true);
  assert.equal(ap.appCommitsResolve(['APP-PARITY-WEB BRO-94751'], 'BRO-9475'), false);
});

// BRO-9661: under the Done gate's sandbox gh is refused, so this card's own VERIFY could never pass.
test("a parity card's VERIFY gets a verdict under the Done gate's sandbox, from the local app clone", (t) => {
  const { wrapArgv, permissionSupported } = require('./readonly-check-sandbox.js');
  assert.ok(permissionSupported());
  const clone = fs.mkdtempSync(path.join(os.tmpdir(), 'app-clone-'));
  t.after(() => fs.rmSync(clone, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const git = (...a) => execFileSync('git', ['-C', clone, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { stdio: 'ignore' });
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'Port score panels\n\nAPP-PARITY-WEB BRO9475');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  const cwd = fileURLToPath(new URL('../..', import.meta.url));
  const gate = (key, app) => spawnSync(process.execPath, wrapArgv(['node', 'scripts/check-app-parity-resolved.js', `--key=${key}`]).slice(1),
    { cwd, encoding: 'utf8', env: { ...process.env, BSC_APP_REPO: app } });
  assert.equal(gate('BRO9475', clone).status, 0);
  assert.equal(gate('BRO9999', clone).status, 3, 'a clone that may be behind is never a FAIL');
  assert.equal(gate('BRO9475', path.join(clone, 'missing')).status, 3);
});

test('an app commit that wrote the marker with a colon still resolves the card (BRO-10094)', async () => {
  const { createRequire } = await import('node:module');
  const ap = createRequire(import.meta.url)('./app-parity.js');
  assert.equal(ap.appCommitsResolve(['APP-PARITY-WEB: BRO-10023'], 'BRO10023'), true);
  assert.equal(ap.appCommitsResolve(['APP-PARITY-WEB: BRO-10023'], 'BRO1002'), false);
  assert.equal(ap.appCommitsResolve(['APP-PARITY-WEB:BRO-10023'], 'BRO10023'), true);
  assert.equal(ap.appCommitsResolve(['APP-PARITY-WEBBRO10023'], 'BRO10023'), false);
  assert.equal(ap.appCommitsResolve(['APP-PARITY-WEB: 1a2b3c4d5e'], '1a2b3c4d5e'), true);
});
