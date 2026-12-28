// BRO-8077: scripts/sync-stale-hooks.js replaces a ~/.claude/hooks master only when it is an older version of the
// repo hook, and only after the candidate passed its checks. Real script, scratch repo and scratch ~/.claude.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const { run } = createRequire(import.meta.url)('./sync-stale-hooks.js');

const made = [];
after(() => made.forEach((d) => fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })));
const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const write = (p, s, mode) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); if (mode) fs.chmodSync(p, mode); };
const guard = '# Self-skip if the master exists.\nif [ -f "$HOME/.claude/hooks/$(basename "$0")" ]; then\n  exit 0\nfi\n';
const init = (d) => { fs.mkdirSync(d, { recursive: true }); git(d, 'init', '-q'); git(d, 'config', 'user.email', 't@t'); git(d, 'config', 'user.name', 't'); };

const hook = (body) => `#!/bin/bash\n${guard}${body}\n`;
const master = (body) => `#!/bin/bash\n${body}\n`;

function fixture(v2, { v1 = 'echo v1', masterText = master('echo v1'), origin = 'https://github.com/thomaspryor/Broadwayscore.git', suite } = {}) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sync-hooks-')));
  made.push(tmp);
  const repo = path.join(tmp, 'repo'); const claude = path.join(tmp, 'home', '.claude');
  init(repo); git(repo, 'remote', 'add', 'origin', origin);
  write(path.join(repo, '.claude/cloud-parity.json'), JSON.stringify({ pairs: [{ name: 'hooks', repoDir: '.claude/hooks', globalDir: 'hooks', pattern: '*.sh', mode: 'strip-self-skip' }] }));
  for (const text of [hook(v1), v2]) { write(path.join(repo, '.claude/hooks/a.sh'), text); git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'v'); }
  git(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  init(claude);
  write(path.join(claude, 'hooks/a.sh'), masterText, 0o755);
  if (suite) write(path.join(claude, 'hooks/tests/a/run.sh'), suite, 0o755);
  git(claude, 'add', '-A'); git(claude, 'commit', '-qm', 'base');
  const lines = [];
  return { repo, claude, file: path.join(claude, 'hooks/a.sh'), lines,
    go: (apply) => run({ repoRoot: repo, claudeHome: claude, apply, log: (l) => lines.push(l) }) };
}
const text = (f) => fs.readFileSync(f.file, 'utf8');

test('a strictly-behind master is only reported without --apply', () => {
  const f = fixture(hook('echo v2'));
  assert.equal(f.go(false), 1);
  assert.match(f.lines.join('\n'), /BEHIND \.claude\/hooks\/a\.sh/);
  assert.equal(text(f), master('echo v1'));
});

test('--apply installs it without the self-skip guard, keeps the exec bit, commits only that file', () => {
  const f = fixture(hook('echo v2'), { suite: '#!/bin/bash\n[ "$(bash "$HOME/.claude/hooks/a.sh")" = v2 ]\n' });
  write(path.join(f.claude, 'other.txt'), 'someone else\n'); git(f.claude, 'add', 'other.txt');
  assert.equal(f.go(true), 0, f.lines.join('\n'));
  assert.equal(text(f), master('echo v2'));
  assert.ok(fs.statSync(f.file).mode & 0o100, 'still executable');
  assert.equal(git(f.claude, 'show', '--name-only', '--format=', 'HEAD'), 'hooks/a.sh');
  assert.equal(f.go(true), 0, 'nothing left to do');
});

for (const [name, v2, opts, why] of [
  ['a master with its own edits', hook('echo v2'), { masterText: master('echo mac only') }, /both sides changed/],
  ['a candidate with a syntax error', hook('if then'), {}, /REFUSED a\.sh: syntax/],
  ['a candidate that fails on empty input', hook('exit 2'), {}, /REFUSED a\.sh: smoke run/],
  ['a candidate whose suite fails', hook('echo v2'), { suite: '#!/bin/bash\necho FAIL case-1; exit 1\n' }, /REFUSED a\.sh: its suite failed: FAIL case-1/],
  ['a second self-skip guard that survives stripping', hook(`${guard}echo v2`), {}, /guard could not be removed/],
]) {
  test(`${name} is left alone`, () => {
    const f = fixture(v2, opts); const before = text(f);
    assert.equal(f.go(true), 1);
    assert.match(f.lines.join('\n'), why);
    assert.equal(text(f), before);
  });
}

test('uncommitted master edits and a repo file that is not on origin/main are left alone', () => {
  const f = fixture(hook('echo v2')); fs.appendFileSync(f.file, '# wip\n');
  assert.equal(f.go(true), 1); assert.match(f.lines.join('\n'), /uncommitted edits/);
  const g = fixture(hook('echo v2')); fs.appendFileSync(path.join(g.repo, '.claude/hooks/a.sh'), '# local\n');
  assert.equal(g.go(true), 1); assert.match(g.lines.join('\n'), /not what is on origin\/main/);
});

test('a failed commit puts the old master back', () => {
  const f = fixture(hook('echo v2'));
  write(path.join(f.claude, '.git/hooks/pre-commit'), '#!/bin/bash\nexit 1\n', 0o755);
  assert.throws(() => f.go(true), /masters restored/);
  assert.equal(text(f), master('echo v1'));
});

test('a master edited by another session during the tests is not overwritten', () => {
  const f = fixture(hook('echo v2'));
  write(path.join(f.claude, 'hooks/tests/a/run.sh'), `#!/bin/bash\necho '# newer' >> '${f.file}'\n`, 0o755);
  assert.throws(() => f.go(true), /changed during the tests/);
  assert.match(text(f), /# newer/);
});

test('another repo is refused, and no ~/.claude/hooks (cloud) is a no-op', () => {
  const f = fixture(hook('echo v2'), { origin: 'https://github.com/x/y.git' });
  assert.throws(() => f.go(true), /not a Broadwayscore checkout/);
  assert.equal(run({ repoRoot: f.repo, claudeHome: path.join(f.repo, 'none'), log: () => {} }), 0);
});
