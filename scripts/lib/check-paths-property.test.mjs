// BRO-8548: the safe-form gate admits a read-only checker by SHAPE and the runner enforces the property in a sandbox.
// Red with the fix reverted: the generic form is gone, so slow-market-grade --check-fails and test-*.js are refused.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { isSafeCheckCommand, explainUnsafeCheckCommand, extractCheckPaths } = require('./check-paths.js');
const sandbox = require('./readonly-check-sandbox.js');

test('accepts the read-only checkers and tests the BRO-8524 worker had to bypass', () => {
  for (const cmd of [
    'node scripts/slow-market-grade.js --last-year --check-fails',
    'node scripts/test-ob-exempt-cross-show-hold.js',
    'node scripts/test-core-data-freshness.js',
    'node --test scripts/lib/session-retro.test.mjs',
    'node --test scripts/tests/linear-backlog-verifiability.test.mjs scripts/lib/check-paths-property.test.mjs',
  ]) assert.equal(isSafeCheckCommand(cmd), true, cmd);
});

test('refuses writes, pushes, dispatches, spend, rm and a redirect into data/', () => {
  for (const cmd of [
    'git push origin HEAD:refs/heads/land/x',
    'gh workflow run vercel-deploy.yml',
    'curl -X POST https://api.example.com/x',
    'node scripts/cloud-dispatch.js --card=BRO-1',
    'node scripts/cloud-run-script.js --review-texts',
    'rm -rf data/review-texts',
    'node scripts/check-foo.js > data/shows.json',
    'node scripts/check-foo.js --update-baseline',
    'node scripts/audit-foo.js --fix',
    'node scripts/check-foo.js --write-report',
    'node scripts/check-foo.js --out=data/x.json',
    'node scripts/audit-cast-changes.js --write', 'node scripts/audit-cast-changes.js --gate --write', 'node scripts/audit-foo.js --apply', 'node scripts/check-foo.js --apply-fixes',
    'node scripts/linear-brain.js update BRO-1 --state Done',
    'node scripts/check-foo.js update',
    'node scripts/send-opening-night-broadcast.js --check',
    'node scripts/check-foo.js; rm -rf data',
    'node scripts/check-foo.js --x="a b"',
    'node scripts/../../etc/check-x.js',
  ]) assert.equal(isSafeCheckCommand(cmd), false, cmd);
});

test('the unsandboxed runners (ack-landed, fanout-verified) never get the generic form', () => {
  const cmd = 'node scripts/slow-market-grade.js --last-year --check-fails';
  assert.equal(isSafeCheckCommand(cmd, { sandboxed: false }), false);
  assert.equal(explainUnsafeCheckCommand(cmd).sandbox, true);
  assert.equal(explainUnsafeCheckCommand('node --test scripts/lib/session-retro.test.mjs').sandbox, undefined);
  assert.deepEqual(extractCheckPaths(cmd), ['scripts/slow-market-grade.js'], 'a phantom script still reads as unverifiable, not fail');
});

// The guarantee: whatever a script does, the sandbox stops it.
function runSandboxed(source, cwd) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ro-test-'));
  const file = path.join(dir, 's.cjs');
  fs.writeFileSync(file, source);
  const argv = sandbox.wrapArgv([process.execPath, file]);
  const r = spawnSync(argv[0], argv.slice(1), { cwd, encoding: 'utf8' });
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

test('sandbox: reads and read-only git work', () => {
  const cwd = process.cwd();
  const ok = runSandboxed(`const cp=require('child_process');require('fs').readFileSync('package.json','utf8');console.log(cp.execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).length>0?'ok':'no')`, cwd);
  assert.equal(ok.status, 0, ok.out);
  assert.match(ok.out, /ok/);
});

test('sandbox: a write into data/ or the repo is denied', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ro-cwd-'));
  fs.mkdirSync(path.join(cwd, 'data'));
  const r = runSandboxed(`require('fs').writeFileSync(['da','ta'].join('')+'/x.json','{}')`, cwd);
  assert.notEqual(r.status, 0);
  assert.equal(fs.existsSync(path.join(cwd, 'data', 'x.json')), false);
  assert.ok(sandbox.sandboxDenied(r.out), r.out);
  fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

test('sandbox: git push, curl, rm, a shell and a socket are refused', () => {
  for (const body of [
    `require('child_process').execFileSync('git',['push','origin','HEAD'])`,
    `require('child_process').execFileSync('git',['-c','core.pager=sh','log','-1'])`,
    `require('child_process').execFileSync('git',['log','--output=/tmp/x'])`,
    `require('child_process').execFileSync('curl',['-X','POST','http://localhost:1'])`,
    `require('child_process').spawnSync('rm',['-rf','data'])`,
    `require('child_process').execSync('echo hi')`,
    `require('net').connect(80,'127.0.0.1')`,
    `require('https').request('https://example.com')`,
    `require('dns').lookup('example.com',()=>{})`,
  ]) {
    const r = runSandboxed(body, process.cwd());
    assert.notEqual(r.status, 0, body);
    assert.ok(sandbox.sandboxDenied(r.out), `${body}\n${r.out}`);
  }
});

test('wrapIfSandboxed wraps only the generic form', () => {
  const plain = ['node', '--test', 'scripts/lib/session-retro.test.mjs'];
  assert.deepEqual(sandbox.wrapIfSandboxed('node --test scripts/lib/session-retro.test.mjs', plain).argv, plain);
  const w = sandbox.wrapIfSandboxed('node scripts/slow-market-grade.js --last-year --check-fails', ['node', 'scripts/slow-market-grade.js', '--last-year', '--check-fails']);
  assert.equal(w.sandboxed, true);
  assert.ok(w.argv.includes('--permission') && w.argv.includes(sandbox.GUARD));
});

// BRO-8548 ship-check findings: the escapes a reviewer proved against the first cut of the guard.
test('sandbox: a refusal the check swallows still ends the run unverifiable (exit 97), never a pass', () => {
  const r = runSandboxed(`try{require('child_process').execSync('echo hi')}catch(e){}; process.exit(0)`, process.cwd());
  assert.equal(r.status, sandbox.REFUSED_EXIT, r.out);
  assert.ok(sandbox.sandboxDenied('', r.status));
});

test('sandbox: node:sqlite and a caller-supplied git env cannot write outside scratch', () => {
  const mark = path.join(os.tmpdir(), `ro-escape-${process.pid}`);
  fs.rmSync(mark, { force: true });
  const sq = runSandboxed(`const {DatabaseSync}=require('node:sqlite'); new DatabaseSync(${JSON.stringify(mark + '-sql')})`, process.cwd());
  assert.notEqual(sq.status, 0, sq.out);
  assert.equal(fs.existsSync(mark + '-sql'), false, 'sqlite wrote outside the scratch dir');
  const g = runSandboxed(`require('child_process').execFileSync('git',['status'],{env:{...process.env,GIT_CONFIG_COUNT:'1',GIT_CONFIG_KEY_0:'core.fsmonitor',GIT_CONFIG_VALUE_0:'touch ${mark}'}})`, process.cwd());
  assert.equal(fs.existsSync(mark), false, `git env ran a program: ${g.out}`);
});

test('shape: flag values with .. or an absolute path, and notify/help/yes style flags, are refused', () => {
  for (const bad of [
    'node scripts/check-foo.js --dir=../../etc', 'node scripts/check-foo.js --dir=/etc/passwd',
    'node scripts/check-foo.js --notify', 'node scripts/check-foo.js --create-issue', 'node scripts/check-foo.js --yes', 'node scripts/check-foo.js --help',
  ]) assert.equal(isSafeCheckCommand(bad), false, bad);
});

// BRO-8995: a check that catches Node's permission error and prints only its message (validate-show-venue.js:
// "Fatal: Error: Access to this API has been restricted...") lost the ERR_ACCESS_DENIED code, so the recheck read the
// denial as a real failure and handed BRO-8666 back to a worker.
test('sandbox: a denial printed as a bare message (no error code) still reads as a denial', () => {
  const r = runSandboxed(`try{require('fs').mkdirSync(${JSON.stringify(path.join(os.tmpdir(), `ro-msg-${process.pid}`))})}catch(e){console.error('Fatal: '+e.message);process.exit(1)}`, process.cwd());
  assert.notEqual(r.status, 0, r.out);
  assert.ok(!/ERR_ACCESS_DENIED/.test(r.out), 'fixture must hide the code');
  assert.ok(sandbox.sandboxDenied(r.out, r.status), r.out);
});
