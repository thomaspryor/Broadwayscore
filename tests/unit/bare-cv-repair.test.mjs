// BRO-9746: bare contentVerification verdicts get their stripped fields back from git history.
// Rules: scripts/lib/bare-cv-repair.js. The CLI cases run the real script on a depth-1 clone, as CI does.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync, spawnSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const { isBareVerdict, findSourceVerdict, restorableFields, holdReason, isAlreadyRestored } = require('../../scripts/lib/bare-cv-repair.js');
const { reconcileProtectedFields } = require('../../scripts/lib/restore-protected-fields.js');
const { restoreEntries, readBlobs } = require('../../scripts/repair-bare-cv-verdicts.js');
const SCRIPT = path.resolve(import.meta.dirname, '../../scripts/repair-bare-cv-verdicts.js');

const URL = 'https://example.com/review-a';
const FULL = { isValid: true, wrongProduction: false, wrongArticle: false, isFilmTv: false, confidence: 'high', reasoning: 'r', issues: ['i'], verifiedAt: '2026-05-01T00:00:00.000Z', contentHash: 'abc' };
const rec = (cv, extra = {}) => ({ url: URL, contentVerification: cv, ...extra });
const BARE = { wrongProduction: false, wrongArticle: false };

test('isBareVerdict: only the three flags, at least one of them', () => {
  assert.equal(isBareVerdict(BARE), true);
  assert.equal(isBareVerdict({ isFilmTv: false }), true);
  assert.equal(isBareVerdict(FULL), false);
  assert.equal(isBareVerdict({ ...BARE, confidence: 'high' }), false);
  for (const v of [{}, null, undefined, [], 'x']) assert.equal(isBareVerdict(v), false);
});

test('restores every field of the full verdict except isValid, and never a flag', () => {
  const add = restorableFields(rec(BARE), rec(FULL));
  assert.deepEqual(add, { confidence: 'high', reasoning: 'r', issues: ['i'], verifiedAt: FULL.verifiedAt, contentHash: 'abc' });
});

test('leaves the file alone: other url, other flags, bare or unstamped ancestor, verdict not bare', () => {
  assert.equal(restorableFields(rec(BARE), rec(FULL, { url: 'https://example.com/other' })), null);
  assert.equal(restorableFields({ contentVerification: BARE }, { contentVerification: FULL }), null, 'no url on either');
  assert.equal(restorableFields(rec(BARE), rec({ ...FULL, wrongArticle: true })), null);
  assert.equal(restorableFields(rec(BARE), rec({ ...FULL, isFilmTv: true })), null, 'a true flag the bare verdict lacks');
  assert.equal(restorableFields(rec(BARE), rec(BARE)), null);
  assert.equal(restorableFields(rec(BARE), rec({ ...BARE, confidence: 'high' })), null, 'no verifiedAt or contentHash');
  assert.equal(restorableFields(rec(FULL), rec(FULL)), null);
  assert.equal(restorableFields(rec(BARE), undefined), null);
});

test('findSourceVerdict takes the newest matching version, past versions that carry no full verdict on this review', () => {
  const hist = [rec(BARE), undefined, rec(FULL, { url: 'https://example.com/other' }), rec({ ...FULL, reasoning: 'newest' }), rec(FULL)];
  assert.deepEqual(findSourceVerdict(rec(BARE), hist), { index: 3, supersededBy: -1 });
  assert.equal(findSourceVerdict(rec(BARE), hist.slice(0, 3)).index, -1);
  assert.equal(findSourceVerdict(rec(BARE), []).index, -1);
});

test('findSourceVerdict: a newer full verdict that disagrees supersedes an older clean one', () => {
  const newer = rec({ ...FULL, wrongProduction: true });
  assert.deepEqual(findSourceVerdict(rec(BARE), [rec(BARE), newer, rec(FULL)]), { index: 2, supersededBy: 1 });
  assert.deepEqual(findSourceVerdict(rec(BARE), [rec({ ...BARE, confidence: 'high' }), rec(FULL)]), { index: 1, supersededBy: 0 }, 'unstamped but not bare');
  assert.deepEqual(findSourceVerdict(rec(BARE), [newer]), { index: -1, supersededBy: -1 }, 'nothing to restore, nothing to hold');
  const clean = rec({ ...FULL, isValid: false });
  assert.equal(findSourceVerdict(rec(BARE), [clean, rec(FULL)]).index, 0, 'the newer verdict is the source, so holdReason sees its isValid false');
});

test('restoreEntries reads each file again right before its own write', () => {
  const disk = { 'a/1.json': rec(BARE, { note: 'old' }), 'a/2.json': rec(BARE, { note: 'old' }) };
  const newer = { ...FULL, reasoning: 'newer', verifiedAt: '2026-12-30T00:00:00.000Z' };
  const write = (rel, r) => {
    disk[rel] = r;
    if (rel === 'a/1.json') { disk['a/2.json'] = rec(newer); disk['a/3.json'] = rec(BARE, { note: 'new' }); } // another job writes meanwhile
    return { wrote: true };
  };
  disk['a/3.json'] = rec(BARE, { note: 'old' });
  const entries = Object.keys(disk).map((file) => ({ file, blob: 'x' }));
  const tally = restoreEntries(entries, new Map([['x', rec(FULL)]]), { read: (f) => structuredClone(disk[f]), write });
  assert.deepEqual(tally, { restored: 2, 'no longer bare, newer verdict': 1 });
  assert.equal(disk['a/2.json'].contentVerification.reasoning, 'newer');
  assert.equal(disk['a/3.json'].note, 'new');
  assert.equal(disk['a/3.json'].contentVerification.confidence, 'high');
});

test('holdReason: any true flag is held, clean verdicts are not', () => {
  assert.match(holdReason(rec({ ...BARE, wrongProduction: true })), /wrongProduction/);
  assert.match(holdReason(rec({ ...BARE, isFilmTv: true })), /isFilmTv/);
  assert.equal(holdReason(rec(BARE), rec(FULL)), null);
  assert.equal(holdReason(rec(BARE), rec({ ...FULL, articleType: 'review', wrongShow: false })), null);
});

test('holdReason: a clean-flag source verdict that still speaks against the review is held', () => {
  const { NON_REVIEW_CV_ARTICLE_TYPES } = require('../../scripts/lib/review-guards.js');
  for (const articleType of [...NON_REVIEW_CV_ARTICLE_TYPES, 'other']) {
    assert.match(holdReason(rec(BARE), rec({ ...FULL, articleType })) || '', /articleType/, articleType);
  }
  assert.match(holdReason(rec(BARE), rec({ ...FULL, wrongShow: true })) || '', /wrongShow/);
  assert.match(holdReason(rec(BARE), rec({ ...FULL, isValid: false })) || '', /isValid/);
});

test('a verdict made for another show is never the source', () => {
  assert.equal(restorableFields(rec(BARE, { showId: 'a-2020' }), rec(FULL, { showId: 'b-2020' })), null);
  assert.ok(restorableFields(rec(BARE, { showId: 'a-2020' }), rec(FULL, { showId: 'a-2020' })));
  assert.ok(restorableFields(rec(BARE, { showId: 'a-2020' }), rec(FULL)), 'one side without a showId is not a mismatch');
});

test('isAlreadyRestored: the same verdict is back, not a bare or a newer one', () => {
  const { isValid, ...back } = FULL;
  assert.equal(isAlreadyRestored(rec(back), rec(FULL)), true);
  assert.equal(isAlreadyRestored(rec(BARE), rec(FULL)), false);
  assert.equal(isAlreadyRestored(rec({ ...back, verifiedAt: '2026-12-01T00:00:00.000Z' }), rec(FULL)), false);
});

test('same fields as the fixed writer (restoreCvContext) carries, so repaired and new files match', () => {
  const remote = { showId: 's-2020', outletId: 'o', ...rec(FULL) };
  const local = { showId: 's-2020', outletId: 'o', url: URL };
  reconcileProtectedFields(local, remote, null);
  const { wrongProduction, wrongArticle, isFilmTv, ...context } = local.contentVerification;
  assert.deepEqual(restorableFields(rec({ wrongProduction, wrongArticle, isFilmTv }), rec(FULL)), context);
});

test('readBlobs: no ids means no git call', () => {
  assert.equal(readBlobs('/no/such/repo', []).size, 0);
});

test('CLI: a --max that is not a whole number is refused, in every mode', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bare-cv-max-'));
  try {
    fs.mkdirSync(path.join(dir, 'zz-test-show-2020'));
    fs.writeFileSync(path.join(dir, 'zz-test-show-2020', 'a.json'), JSON.stringify(rec(BARE)));
    const run = (...a) => spawnSync(process.execPath, [SCRIPT, `--review-texts-dir=${dir}`, ...a], { encoding: 'utf8' }).status;
    assert.equal(run('--count', '--max=1'), 0);
    assert.equal(run('--count', '--max=0'), 1);
    for (const bad of ['abc', '', '1.5', '-1']) {
      assert.equal(run('--count', `--max=${bad}`), 2, `--count --max=${bad}`);
      assert.equal(run('--manifest=x.json', '--apply', `--max=${bad}`), 2, `--apply --max=${bad}`);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});

test('CLI: manifest from full history, applied to a depth-1 clone, touches only the verdict', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bare-cv-'));
  try {
    const origin = path.join(tmp, 'origin');
    const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'core.hooksPath=/dev/null', '-C', cwd, ...a], { encoding: 'utf8' });
    const put = (rel, d) => { fs.mkdirSync(path.join(origin, path.dirname(rel)), { recursive: true }); fs.writeFileSync(path.join(origin, rel), JSON.stringify(d, null, 2)); };
    const commit = () => { git(origin, 'add', '-A'); git(origin, 'commit', '-qm', 'x'); };
    const mk = (slug, cv) => ({ showId: 'zz-test-show-2020', outletId: slug, outlet: slug, criticName: 'A Critic', url: `https://example.com/${slug}`, contentVerification: cv });
    const f = (n) => `zz-test-show-2020/${n}.json`;
    fs.mkdirSync(origin);
    git(origin, 'init', '-q', '-b', 'main');
    git(origin, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
    put(f('plain'), mk('plain', FULL));
    put(f('old-name'), mk('renamed', FULL));
    put(f('accused'), mk('accused', { ...FULL, wrongProduction: true }));
    put(f('feature'), mk('feature', { ...FULL, articleType: 'feature' }));
    put(f('overruled'), mk('overruled', FULL));
    put(f('moved-url'), { ...mk('moved-url', FULL), url: 'https://example.com/elsewhere' });
    commit();
    put(f('overruled'), mk('overruled', { ...FULL, wrongProduction: true }));
    commit();
    put(f('plain'), mk('plain', BARE));
    put(f('overruled'), mk('overruled', BARE));
    fs.unlinkSync(path.join(origin, f('old-name')));
    put(f('renamed'), mk('renamed', BARE));
    put(f('accused'), mk('accused', { ...BARE, wrongProduction: true }));
    put(f('feature'), mk('feature', BARE));
    put(f('moved-url'), mk('moved-url', BARE));
    commit();

    const manifest = path.join(tmp, 'manifest.json');
    const run = (dir, ...a) => spawnSync(process.execPath, [SCRIPT, `--review-texts-dir=${dir}`, ...a], { encoding: 'utf8' });
    const built = run(origin, `--build-manifest=${manifest}`);
    assert.equal(built.status, 0, built.stderr + built.stdout);
    const m = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    assert.deepEqual(m.counts, { bare: 6, restorable: 2, held: 3, noFullVerdict: 1 });
    assert.deepEqual(m.entries.map((e) => e.file).sort(), [f('plain'), f('renamed')]);
    assert.deepEqual([...m.held].sort(), [f('accused'), f('feature'), f('overruled')]);
    // The apply step re-checks the hold itself: an entry that should never have been listed is skipped.
    const blobOf = (n) => git(origin, 'rev-parse', `HEAD~1:${f(n)}`).trim();
    m.entries.push({ file: f('feature'), blob: blobOf('feature') });
    fs.writeFileSync(manifest, JSON.stringify(m));
    const onlyHeld = path.join(tmp, 'held.json');
    fs.writeFileSync(onlyHeld, JSON.stringify({ entries: [{ file: f('feature'), blob: blobOf('feature') }] }));

    const ci = path.join(tmp, 'ci');
    execFileSync('git', ['clone', '-q', '--depth=1', `file://${origin}`, ci]);
    assert.equal(run(ci, `--build-manifest=${path.join(tmp, 'no.json')}`).status, 1, 'a shallow clone cannot build the manifest');
    const read = (n) => JSON.parse(fs.readFileSync(path.join(ci, f(n)), 'utf8'));
    const dry = run(ci, `--manifest=${manifest}`);
    assert.equal(dry.status, 0, dry.stderr + dry.stdout);
    assert.deepEqual(read('plain').contentVerification, BARE, 'dry run writes nothing');
    assert.equal(run(ci, `--manifest=${manifest}`, '--apply').status, 1, '--apply needs --max');
    assert.equal(run(ci, `--manifest=${manifest}`, '--apply', '--max=1').status, 1, 'more changes than --max');
    assert.deepEqual(read('plain').contentVerification, BARE);

    const applied = run(ci, `--manifest=${manifest}`, '--apply', '--max=2');
    assert.equal(applied.status, 0, applied.stderr + applied.stdout);
    const { isValid, ...restored } = FULL;
    for (const n of ['plain', 'renamed']) {
      const { isFilmTv, ...want } = restored; // the bare verdict had no isFilmTv; flags are never added
      assert.deepEqual(read(n).contentVerification, want);
    }
    assert.deepEqual(read('accused').contentVerification, { ...BARE, wrongProduction: true });
    assert.deepEqual(read('moved-url').contentVerification, BARE);
    assert.deepEqual(read('feature').contentVerification, BARE);
    assert.equal(run(ci, `--manifest=${onlyHeld}`, '--apply', '--max=2').status, 1, 'restored nothing at all');
    const again = run(ci, `--manifest=${manifest}`, '--apply', '--max=2');
    assert.equal(again.status, 0);
    assert.match(again.stdout, /0 restored, 2 already restored/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});
