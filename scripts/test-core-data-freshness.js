#!/usr/bin/env node
'use strict';
require('./lib/refuse-under-bare-node-test.js'); // BRO-7984: exits 0 if the node --test runner picked this file up
// hygiene-help-flag-ok: fixture test that only writes a temp dir under os.tmpdir() and removes it
// BRO-8524 class guard: the slow-market grader names its core-data commit and refuses a clean grade on stale core data.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { coreDataVerdict, readCoreDataStamp, checkLoadedFiles } = require('./lib/core-data-freshness');

const H = 3600000;
const now = Date.parse('2026-11-30T12:00:00Z');
const v = (ageH, max) => coreDataVerdict({ sha: 'abcdef1234567', committedAtMs: now - ageH * H }, now, max);
assert.strictEqual(v(2).ok, true, 'a 2h-old copy passes');
assert.ok(v(2).line.includes('abcdef1') && v(2).line.includes('2h old'), 'line names the commit and its age');
assert.strictEqual(v(30).ok, false, '30h old is refused');
assert.ok(/30h old/.test(v(30).problem), 'refusal says how old');
assert.strictEqual(v(30, 48).ok, true, 'limit is adjustable');
assert.strictEqual(coreDataVerdict({ sha: 'abcdef1', committedAtMs: null }, now).ok, false, 'an undatable commit cannot be called fresh');
assert.strictEqual(coreDataVerdict(null, now).ok, true, 'no stamp (CI checkout, Mac symlinks): nothing to check');

// Hermetic end to end: a temp core clone with a commit dated 3 days ago and a stamp pointing at it.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'core-fresh-'));
const clone = path.join(tmp, 'core');
fs.mkdirSync(clone);
const old = new Date(Date.now() - 72 * H).toISOString();
const git = (...a) => execFileSync('git', ['-C', clone, ...a], { env: { ...process.env, GIT_COMMITTER_DATE: old, GIT_AUTHOR_DATE: old, GIT_CONFIG_GLOBAL: '/dev/null' }, encoding: 'utf8' }).trim();
git('init', '-q');
fs.writeFileSync(path.join(clone, 'f'), 'x');
// The grader's own data files must match the clone (BRO-8524 file-hash check): mirror the repo's copies when present.
for (const n of ['shows.json', 'reviews.json']) {
  const src = path.join(__dirname, '..', 'data', n);
  if (fs.existsSync(src)) { fs.copyFileSync(src, path.join(clone, n)); fs.mkdirSync(path.join(tmp, 'data'), { recursive: true }); fs.copyFileSync(src, path.join(tmp, 'data', n)); }
}
git('add', '.');
git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'old');
const sha = git('rev-parse', 'HEAD');
const stampFile = path.join(tmp, 'stamp');
fs.writeFileSync(stampFile, sha + '\n');
const env = { ...process.env, CORE_DATA_DIR: clone, CORE_DATA_SHA_FILE: stampFile };
const stamp = readCoreDataStamp({ root: tmp, env });
assert.strictEqual(stamp.sha, sha);
assert.strictEqual(stamp.isCloneHead, true, 'stamp equals the clone HEAD');
assert.strictEqual(coreDataVerdict(stamp, Date.now()).ok, true, 'a copy of the clone HEAD is current even when that commit is old (quiet core repo)');
assert.ok(Math.abs(Date.now() - 72 * H - stamp.committedAtMs) < 5 * 60000, 'commit date read from the clone');

const run = (extra) => spawnSync('node', [path.join(__dirname, 'slow-market-grade.js'), '--show=x', '--check-gaps', ...extra], { env, encoding: 'utf8' });
fs.writeFileSync(path.join(clone, 'g'), 'y'); git('add', 'g');
git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'newer');
fs.writeFileSync(stampFile, sha + '\n'); // the copy is now behind the clone HEAD
const stale = run([]);
assert.strictEqual(stale.status, 3, `stale core data must exit 3, got ${stale.status}: ${stale.stderr}`);
assert.ok(/REFUSED: core data [0-9a-f]{7} is 7\d(\.\d)?h old/.test(stale.stderr), `clear message: ${stale.stderr}`);
const lenient = run(['--max-core-age-hours=100']);
assert.notStrictEqual(lenient.status, 3, 'a wider limit gets past the freshness gate');

// File-hash gate (BRO-8524): the stamp can say "clone HEAD" while the files read are a different, smaller copy.
const hroot = path.join(tmp, 'root'); fs.mkdirSync(path.join(hroot, 'data'), { recursive: true });
const hclone = path.join(tmp, 'hclone'); fs.mkdirSync(hclone);
const hgit = (...a) => execFileSync('git', ['-C', hclone, ...a], { env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' }, encoding: 'utf8' }).trim();
hgit('init', '-q');
fs.writeFileSync(path.join(hclone, 'shows.json'), JSON.stringify({ shows: [{ id: 'a' }, { id: 'b' }] }));
fs.writeFileSync(path.join(hclone, 'reviews.json'), '{"reviews":[]}');
hgit('add', '.'); hgit('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'x');
const henv = { ...process.env, CORE_DATA_DIR: hclone };
fs.copyFileSync(path.join(hclone, 'shows.json'), path.join(hroot, 'data', 'shows.json'));
fs.copyFileSync(path.join(hclone, 'reviews.json'), path.join(hroot, 'data', 'reviews.json'));
let chk = checkLoadedFiles({ root: hroot, env: henv });
assert.deepStrictEqual([chk.mismatched, chk.missing], [[], []], 'identical copies match');
fs.writeFileSync(path.join(hroot, 'data', 'shows.json'), JSON.stringify({ shows: [{ id: 'a' }] })); // a partial copy: one show short
chk = checkLoadedFiles({ root: hroot, env: henv });
assert.deepStrictEqual(chk.mismatched, ['shows.json'], 'a short shows.json is caught');
fs.writeFileSync(path.join(hroot, 'data', '.core-data-sha'), hgit('rev-parse', 'HEAD') + '\n'); // stamp claims clone HEAD
const st = readCoreDataStamp({ root: hroot, env: henv });
assert.strictEqual(st.isCloneHead, true, 'the stamp alone says clone HEAD');
const verdict = coreDataVerdict(st, Date.now());
assert.strictEqual(verdict.ok, false, 'but the file hash check refuses it');
assert.ok(/shows\.json/.test(verdict.problem) && /differ from the core data clone/.test(verdict.problem), verdict.problem);
fs.rmSync(path.join(hroot, 'data', 'reviews.json'));
assert.deepStrictEqual(checkLoadedFiles({ root: hroot, env: henv }).missing, ['reviews.json'], 'a missing file is reported');

// A file the clone does not track at HEAD cannot be verified: not a match.
const uclone = path.join(tmp, 'uclone'); fs.mkdirSync(uclone);
execFileSync('git', ['-C', uclone, 'init', '-q']);
fs.writeFileSync(path.join(uclone, 'other.json'), '{}');
execFileSync('git', ['-C', uclone, 'add', 'other.json']);
execFileSync('git', ['-C', uclone, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'x']);
fs.copyFileSync(path.join(hclone, 'reviews.json'), path.join(hroot, 'data', 'reviews.json'));
assert.deepStrictEqual(checkLoadedFiles({ root: hroot, env: { ...process.env, CORE_DATA_DIR: uclone } }).mismatched, ['shows.json', 'reviews.json'], 'files untracked in the clone are not verified');

fs.rmSync(tmp, { recursive: true, force: true });
console.log('core-data freshness: ok');
