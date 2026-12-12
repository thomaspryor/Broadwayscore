import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
const { changeOnMain } = createRequire(import.meta.url)('./visual-approval.js');

function fixture(t, initial = 'old\n') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'void-guard-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const write = (name, data) => fs.writeFileSync(path.join(dir, name), data);
  git('init', '-q', '-b', 'main');
  write('file', initial); git('add', '.'); git('commit', '-qm', 'main base');
  git('checkout', '-q', '--orphan', 'hold'); git('commit', '-qam', 'unrelated base');
  return { dir, git, write, settled: () => changeOnMain('hold', dir, 'main', { allowNoBase: true }) };
}

test('changed blobs match despite unrelated main files', (t) => {
  const { git, write, settled } = fixture(t);
  write('file', 'new\n'); git('commit', '-qam', 'held change');
  git('checkout', '-q', 'main'); write('file', 'new\n'); write('unrelated', 'main only\n'); git('add', '.'); git('commit', '-qm', 'landed');
  assert.equal(settled(), true);
});

test('a reverse-applicable patch is insufficient when the full blob differs', (t) => {
  const tail = Array.from({ length: 12 }, (_, i) => `line ${i}\n`).join('');
  const { git, write, settled } = fixture(t, `old\n${tail}`);
  write('file', `new\n${tail}`); git('commit', '-qam', 'held change');
  git('checkout', '-q', 'main'); write('file', `new\n${tail}extra\n`); git('commit', '-qam', 'different blob');
  assert.equal(settled(), false);
});

test('an earlier unlanded hold commit cannot be ignored', (t) => {
  const { git, write, settled } = fixture(t);
  write('earlier', 'unlanded\n'); git('add', '.'); git('commit', '-qm', 'earlier change');
  write('file', 'new\n'); git('commit', '-qam', 'held tip');
  git('checkout', '-q', 'main'); write('file', 'new\n'); git('commit', '-qam', 'landed tip only');
  assert.equal(settled(), false);
});
