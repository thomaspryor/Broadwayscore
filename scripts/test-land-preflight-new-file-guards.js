#!/usr/bin/env node
'use strict';
require('./lib/refuse-under-bare-node-test.js'); // BRO-7984: exits 0 if the node --test runner picked this file up
require('./lib/cli-help').exitOnHelp(module); // BRO-1711: --help prints usage and exits 0 before any temp repo is made
/**
 * BRO-8539: land-preflight must run the bare-node-test and sibling-matchers-diacritics guards when the pushed
 * diff ADDS a scripts/test-*.js or scripts/lib/*.js file (checkNewFileGuards), so the refusal takes seconds
 * instead of a land run. Real temp git repos with stand-in guard tests at the two real guard paths.
 *   node scripts/test-land-preflight-new-file-guards.js     exit 0 = all cases pass
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { pathToFileURL } = require('url');

const GUARDS = ['scripts/lib/bare-node-test-guard.test.mjs', 'tests/unit/sibling-matchers-diacritics.test.mjs'];
// Stand-in for the real guard: fails when a tracked scripts/test-*.js lacks the refuse require, like the real one.
// Built from parts: bare-node-test-guard flags a literal node-test import in this file as a suite.
const NT = ['node', 'test'].join(':');
const FAKE_BARE = `import { test } from '${NT}';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
test('bare node test guard', () => {
  for (const f of execFileSync('git', ['ls-files'], { encoding: 'utf8', maxBuffer: 1 << 26 }).split('\\n').filter((x) => /^scripts\\/test-[^/]*\\.js$/.test(x))) {
    assert.match(fs.readFileSync(f, 'utf8'), /refuse-under-bare-node-test/, f);
  }
});
`;
const FAKE_OK = `import { test } from '${NT}';\ntest('ok', () => {});\n`;

function sh(cwd, cmd, args) {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, `${cmd} ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
}
function write(root, rel, text) {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
}
function makeRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nfg-test-'));
  sh(root, 'git', ['init', '-q', '-b', 'main']);
  sh(root, 'git', ['config', 'user.email', 't@invalid']);
  sh(root, 'git', ['config', 'user.name', 't']);
  write(root, GUARDS[0], FAKE_BARE);
  write(root, GUARDS[1], FAKE_OK);
  sh(root, 'git', ['add', '--', ...GUARDS]);
  sh(root, 'git', ['commit', '-q', '-m', 'base']);
  return root;
}
function branch(root, files) {
  sh(root, 'git', ['checkout', '-q', '-b', `b${Math.random().toString(36).slice(2, 8)}`]);
  for (const [rel, text] of Object.entries(files)) write(root, rel, text);
  sh(root, 'git', ['add', '--', ...Object.keys(files)]);
  sh(root, 'git', ['commit', '-q', '-m', 'change']);
  const tip = sh(root, 'git', ['rev-parse', 'HEAD']).trim();
  sh(root, 'git', ['checkout', '-q', 'main']);
  return tip;
}

(async () => {
  const P = await import(pathToFileURL(path.join(__dirname, 'lib', 'land-preflight.mjs')).href);
  assert.strictEqual(typeof P.checkNewFileGuards, 'function', 'land-preflight must export checkNewFileGuards');
  const root = makeRepo();
  const run = (src, extra = {}) => P.checkNewFileGuards({ root, base: 'main', src, env: {}, ...extra });
  try {
    // 1. trigger matching
    for (const f of ['scripts/test-x.js', 'scripts/foo-test.js', 'scripts/newsletter/send-test.mjs', 'scripts/lib/new-matcher.js']) assert.ok(P.isNewFileGuardTrigger(f), f);
    for (const f of ['scripts/lib/x.test.mjs', 'src/app/page.tsx', 'scripts/lib/data.json', 'scripts/audit-shows.js']) assert.ok(!P.isNewFileGuardTrigger(f), f);

    // 2. new scripts/test-*.js without the refuse require -> fail, naming the file
    const bad = branch(root, { 'scripts/test-bad.js': "console.log('hi');\n" });
    const rBad = run(bad);
    assert.strictEqual(rBad.status, 'fail', JSON.stringify(rBad));
    assert.match(rBad.message, /scripts\/test-bad\.js/);
    assert.match(rBad.message, /NO-LAND-PREFLIGHT/);

    // 3. the same file with the require first -> clean
    const good = branch(root, { 'scripts/test-good.js': "require('./lib/refuse-under-bare-node-test.js');\n" });
    assert.strictEqual(run(good).status, 'clean');

    // 4. a diff that adds no trigger file never starts a worktree
    const docs = branch(root, { 'docs/note.md': 'x\n' });
    let spawned = 0;
    const rDocs = run(docs, { seams: { run: () => { spawned++; return { status: 0 }; } } });
    assert.strictEqual(rDocs.status, 'clean');
    assert.strictEqual(spawned, 0);

    // 5. the rebased tip is the judged tree when the rebase is clean
    const rRebase = run(good, { rebase: { status: 'clean', tip: bad } });
    assert.strictEqual(rRebase.status, 'fail');

    // 6. fail-open and switches: kill switch, tiny budget, timeout, missing guards
    assert.strictEqual(run(bad, { env: { LAND_NEW_FILE_GUARDS_DISABLE: '1' } }).status, 'off');
    assert.strictEqual(run(bad, { budgetMs: 1000 }).status, 'skip');
    assert.strictEqual(run(bad, { seams: { run: () => ({ status: null, signal: 'SIGTERM' }) } }).status, 'skip');
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'nfg-noguard-'));
    try {
      sh(bare, 'git', ['init', '-q', '-b', 'main']);
      sh(bare, 'git', ['config', 'user.email', 't@invalid']);
      sh(bare, 'git', ['config', 'user.name', 't']);
      write(bare, 'README.md', 'x\n');
      sh(bare, 'git', ['add', '--', 'README.md']);
      sh(bare, 'git', ['commit', '-q', '-m', 'base']);
      const tip = branch(bare, { 'scripts/test-new.js': 'x\n' });
      assert.strictEqual(P.checkNewFileGuards({ root: bare, base: 'main', src: tip, env: {} }).status, 'skip');
    } finally {
      fs.rmSync(bare, { recursive: true, force: true });
    }

    // 7. the real hook path is wired: runHook source calls it before the fast-test skip branches
    const src = fs.readFileSync(path.join(__dirname, 'lib', 'land-preflight.mjs'), 'utf8');
    assert.ok(src.indexOf('checkNewFileGuards)({ root') > 0 && src.indexOf('checkNewFileGuards)({ root') < src.indexOf('const ft = v.decision'), 'runHook must run checkNewFileGuards before fastTestsCheck');
    console.log('ok: land-preflight runs the new-file guards (8 cases)');
  } finally {
    sh(root, 'git', ['worktree', 'prune']);
    fs.rmSync(root, { recursive: true, force: true });
  }
})().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
