// BRO-10060. Compare committed trees, independent of a working copy's contents.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import check from './outgoing-review-json.js';

const script = fileURLToPath(new URL('./outgoing-review-json.js', import.meta.url));
const id = 'b'.repeat(40);

test('fatal UTF-8, whitespace and actual JSON syntax, not a marker substring', () => {
  for (const text of ['null', ' 1\n', '"<<<<<<<< HEAD"', '{"a":"🎭\\n"}']) {
    assert.equal(check.validJson(Buffer.from(text)), true);
  }
  for (const text of ['', '{}{}', '\ufeff{}', '<<<<<', [34, 255, 34], [34, 0xc3, 34]]) {
    assert.equal(check.validJson(Buffer.from(text)), false);
  }
});

test('batch reader counts bytes and rejects missing, extra or misordered data', () => {
  const raw = '"🎭"';
  const second = 'c'.repeat(40);
  const valid = id + ' blob 6\n' + raw + '\n';
  const both = valid + second + ' blob 1\n{\n';
  const items = [{ id, size: 6 }, { id: second, size: 1 }];
  assert.deepEqual(check.parseBatch(Buffer.from(both), items), [second]);
  for (const broken of [valid, both.slice(0, -1), both + '\n', both.replace(id, second),
    both.replace('blob 6', 'tree 6'), both.replace('blob 6', 'blob 4'), both.replace('"\n', '" ')]) {
    assert.throws(() => check.parseBatch(Buffer.from(broken), items));
  }
});

test('batch limits cover both count and aggregate bytes, including the exact boundary', () => {
  const max = 64 * 1024 * 1024;
  const split = (sizes) => [...check.batches(sizes.map(() => id), sizes.map(n => id + ' blob ' + n))].map(b => b.length);
  assert.deepEqual(split([max - 1, 1, 1, max, 1]), [2, 1, 1, 1]);
  assert.deepEqual(split(Array(257).fill(0)), [128, 128, 1]);
  for (const size of [-1, max + 1, '01', '1x', '2.0', '']) assert.throws(() => split([size]));
  for (const line of [id + ' missing', id + ' commit 100', 'c'.repeat(40) + ' blob 2']) {
    assert.throws(() => [...check.batches([id], [line])]);
  }
});

function repo(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'outgoing-json-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5 }));
  const env = { ...process.env, GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' };
  for (const key of Object.keys(env)) {
    if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|COMMON_DIR|PREFIX|CONFIG_COUNT)$/.test(key)) delete env[key];
  }
  const opts = { cwd, env, encoding: 'utf8' };
  const git = (...args) => execFileSync('git', args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const write = (p, value) => {
    fs.mkdirSync(path.dirname(path.join(cwd, p)), { recursive: true });
    fs.writeFileSync(path.join(cwd, p), value);
  };
  const save = () => {
    git('add', '-A');
    git('commit', '-qm', 'checkpoint');
    return git('rev-parse', 'HEAD');
  };
  const verify = (expected, bad) => {
    const r = spawnSync(process.execPath, [script], opts);
    assert.equal(r.status, expected ? 0 : 1, r.stderr);
    assert.equal(r.stdout, expected ? expected + '\n' : '');
    if (expected) assert.equal(r.stderr, '');
    else assert.match(r.stderr, /Cannot verify outgoing review JSON/);
    if (bad) assert.match(r.stderr, new RegExp('Invalid outgoing review JSON files: ' + bad + '\\n'));
    assert.doesNotMatch(r.stderr, /private|show-a|article/);
  };
  git('init', '-qb', 'main', '--object-format=sha1');
  git('config', 'user.name', 'fixture'); git('config', 'user.email', 'test@example.invalid');
  write('show-a/old.json', 'article');
  write('show-a/other.json', '{}');
  const base = save();
  const upstream = 'refs/remotes/origin/main';
  git('update-ref', upstream, base);
  return { git, write, save, verify, base, cwd, upstream };
}

test('ignores existing damage and deletes, checks committed bytes even with a clean replacement in the index', (t) => {
  const { git, write, save, verify, base } = repo(t);
  verify(base);
  write('scratch.txt', '{');
  git('rm', '-q', 'show-a/old.json');
  const good = save();
  write('show-a/other.json', '{');
  verify(good);
  save();
  write('show-a/other.json', '{}');
  git('add', '-A');
  verify(null, 1);
  verify(save());
});

test('exact renames, unusual names, repeated blobs and multiple batches', (t) => {
  const { git, write, save, verify, base } = repo(t);
  const dest = '_pending/a/privaté\t🎭\n two.json';
  write(dest, 'article');
  git('rm', '-q', 'show-a/old.json');
  const tip = save();
  assert.match(git('diff', '-M', '--name-status', base, tip), /^R100/);
  verify(null, 1);
  write(dest, '{}');
  for (let i = 0; i < 135; i++) write('show-a/' + i + '.json', JSON.stringify({ i }));
  verify(save());
  for (const p of [dest, 'show-a/.private.json', 'show-a/other.json']) write(p, Buffer.from([34, 255, 34]));
  save();
  verify(null, 3);
});

test('mode changes to symlinks and gitlinks are never treated as ordinary JSON', (t) => {
  const { cwd, git, save, verify, base } = repo(t);
  git('rm', '-q', 'show-a/other.json');
  fs.symlinkSync('null', path.join(cwd, 'show-a/other.json'));
  save();
  verify(null, 1);
  git('update-index', '--add', '--cacheinfo', '160000,' + base + ',show-a/private.json');
  git('commit', '-qm', 'gitlink');
  verify(null, 2);
});

test('missing base, diverged history and a checkout not pointing at main cannot pass', (t) => {
  const { git, write, save, verify, upstream, base } = repo(t);
  git('update-ref', '-d', upstream);
  verify(null);
  git('update-ref', upstream, base);
  write('show-a/other.json', 'true');
  const main = save();
  git('switch', '-qc', 'other', base);
  verify(null);
  write('show-a/other.json', 'false');
  git('update-ref', upstream, save());
  git('switch', '-q', 'main');
  assert.equal(git('rev-parse', 'HEAD'), main);
  verify(null);
});

test('a replacement object cannot hide damage and missing objects never pass', (t) => {
  const { git, save, verify, base, write, cwd } = repo(t);
  write('show-a/private.json', '{');
  save();
  const bad = git('rev-parse', 'HEAD:show-a/private.json');
  git('replace', bad, git('rev-parse', base + ':show-a/other.json'));
  verify(null, 1);
  fs.unlinkSync(path.join(cwd, '.git', 'objects', bad.slice(0, 2), bad.slice(2)));
  verify(null);
});

test('detached or unrelated branches pointing to the same commit cannot act as main', (t) => {
  const { git, verify } = repo(t);
  git('switch', '-q', '--detach', 'main');
  verify(null);
  git('switch', '-qc', 'other');
  verify(null);
});

test('unrelated byte paths are ignored but ambiguous review filenames fail closed', (t) => {
  const { cwd, save, verify } = repo(t);
  const name = ext => Buffer.concat([Buffer.from(cwd + '/show-a/'), Buffer.from([255]), Buffer.from(ext)]);
  // APFS (the owner's Mac) refuses non-UTF-8 file names, so such a path cannot exist there.
  try { fs.writeFileSync(name('.txt'), 'notes'); }
  catch (e) { if (e.code !== 'EILSEQ') throw e; t.skip('filesystem refuses non-UTF-8 names'); return; }
  verify(save());
  fs.writeFileSync(name('.json'), '{}');
  save();
  verify(null);
});
