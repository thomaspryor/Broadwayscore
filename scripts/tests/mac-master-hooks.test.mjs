// BRO-8077: the repo hooks and their ~/.claude/hooks masters are one text (scripts/check-cloud-parity.js), so a cloud
// edit to a repo hook also changes what the Mac runs. These run each hook AS the Mac master, in a scratch HOME.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { spawnSyncStdinFile } from '../../tests/helpers/spawn-stdin-file.mjs';
const { stripSelfSkip } = createRequire(import.meta.url)('../lib/cloud-parity.js');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const REPO_HOOKS = path.join(ROOT, '.claude', 'hooks');
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mac-master-')));
after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
const home = path.join(tmp, 'home');
const hooks = path.join(home, '.claude', 'hooks');
fs.mkdirSync(hooks, { recursive: true });
for (const h of ['verify-edits.sh', 'worktree-enforce.sh', 'session-start.sh', 'pre-push-review-gate.sh']) {
  fs.writeFileSync(path.join(hooks, h), stripSelfSkip(fs.readFileSync(path.join(REPO_HOOKS, h), 'utf8')));
}
// macOS's own bash 3.2 when present: a launchd or GUI session can run the hooks with it.
const SHELL = fs.existsSync('/bin/bash') ? '/bin/bash' : 'bash';
const git = (cwd, ...a) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { stdio: 'ignore' });
// The owner's checkout, with a linked worktree and the hook that marks the repo as enforced.
const repo = path.join(tmp, 'Broadwayscore');
fs.mkdirSync(path.join(repo, 'scripts'), { recursive: true });
fs.mkdirSync(path.join(repo, '.claude', 'hooks'), { recursive: true });
git(repo, 'init', '-q');
fs.copyFileSync(path.join(REPO_HOOKS, 'worktree-enforce.sh'), path.join(repo, '.claude/hooks/worktree-enforce.sh'));
git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'init');
const wt = path.join(repo, '.claude', 'worktrees', 'w');
git(repo, 'worktree', 'add', '-q', wt);
const clone = path.join(tmp, 'clone'); git(tmp, 'clone', '-q', repo, clone);

// A `node` stub that records its arguments: the Mac must not run the cloud gates' Linear or child-session calls.
const bin = path.join(tmp, 'bin'); fs.mkdirSync(bin);
const calls = path.join(tmp, 'calls.log');
for (const c of ['node', 'git']) {
  const real = execFileSync('which', [c], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(bin, c), `#!/bin/bash\nprintf '%s %s\\n' ${c} "$*" >> ${calls}\nexec ${real} "$@"\n`, { mode: 0o755 });
}

function run(hook, input, { cwd = repo, env = {} } = {}) {
  const e = { ...process.env, HOME: home, BROADWAYSCORE_REPO: repo, ...env };
  for (const k of ['CLAUDE_CODE_REMOTE', 'CLAUDE_PROJECT_DIR', 'VE_ONLY_CODES', 'CLAUDE_CODE_ENTRYPOINT', 'CODEX_HOOK_ADAPTER']) if (!(k in env)) delete e[k];
  return spawnSyncStdinFile(SHELL, [path.join(hooks, hook)], { input: JSON.stringify(input), cwd, env: e, encoding: 'utf8' });
}

const bash = (command, cwd = repo) => run('worktree-enforce.sh', { tool_name: 'Bash', cwd, tool_input: { command } }, { cwd: tmp }).status;
for (const [cmd, want] of [
  // Every write the old Mac master blocked.
  ['cp a scripts/x.js 2>/dev/null', 2], ['cp a scripts/x.js 2>&1', 2], ['mv a scripts/x.js > /dev/null', 2], ['cp a scripts/x.js # note', 2],
  ['echo 2> scripts/x', 2], ['echo &> scripts/x', 2], ['echo hi>scripts/x', 2], ['tee -a scripts/x', 2], ['tee /tmp/a scripts/x', 2],
  ['mv scripts/foo.js /tmp/', 2], ['git rm -f scripts/x.js', 2], ['git mv scripts/a.js b.js', 2], ['install -m 755 a scripts/x.js', 2],
  ["sed -i '' 's|a|b|' scripts/x.js", 2], ['bash -c "cp a scripts/x.js"', 2], ['if true; then cp a src/x.ts; fi', 2],
  ['cp a.js scripts/', 2], ['mv a.js src/', 2], ['timeout 5 cp a scripts/x', 2], ['cp a scripts/new/dir/x.js', 2],
  [`cd ${wt} && git -C ${repo} rm scripts/x.js`, 2],
  // Longer commands, which worktree-git-targets.mjs leaves to the clause scan.
  ['git rm scripts/x.js 2>/dev/null', 2], ['git rm scripts/x.js && git commit -m x', 2], ['git fetch -q; git mv docs/a.md scripts/a.md', 2],
  ['git rm -n scripts/x.js | head', 0], ['git rm docs/a.md && git commit -m "scripts/x"', 0],
  // Quoted paths with spaces, and git behind a wrapper.
  ['cp /tmp/a "scripts/a b.js"', 2], ["echo hi > 'scripts/a b.js'", 2], ['bash -c "git rm scripts/x.js"', 2], ['timeout 5 git rm scripts/x.js', 2],
  // $HOME, find -exec, xargs with option values, sed scripts.
  ['mv /tmp/a "$HOME/../Broadwayscore/scripts/x.js"', 2], ['find /tmp/q -name x -exec cp {} scripts/ \\;', 2], ['ls /tmp | xargs -I {} cp {} scripts/', 2],
  ['cp a "$PWD/scripts/x.js"', 2], ['mv a "$(pwd)/scripts/x.js"', 2], ['tee "${CLAUDE_PROJECT_DIR}/scripts/x"', 2],
  ['git rm $HOME/../Broadwayscore/scripts/x.js', 2], ["sed -i -e s/a/b/ -e 's/c d/e/' src/x.ts", 2], ["sed -E -i '' 's/a/b/' scripts/x.js", 2],
  // Reads, prose and worktree writes pass.
  ['cp scripts/x.js /tmp/', 0], ["node -e 'const f = x => scripts/y'", 0], ['git log -- scripts/x.js | head', 0],
  ['node a.js --notes "a > scripts/x.js"', 0], [`cd ${wt} && git rm scripts/x.js`, 0], [`echo a > ${clone}/scripts/x.js`, 0],
]) test(`worktree-enforce on the Mac: ${cmd.replaceAll(tmp, '')} -> ${want}`, () => assert.equal(bash(cmd), want));

test('worktree-enforce on the Mac: a sed script is not a file under scripts/', () => {
  assert.equal(bash('sed -i s/a/b/ /tmp/f', path.join(repo, 'scripts')), 0);
});

test('worktree-enforce on the Mac: a worktree session cannot write to the main checkout, and there is no bypass', () => {
  assert.equal(bash('echo a > scripts/x.js', wt), 0);
  assert.equal(bash(`echo a > ${repo}/scripts/x.js`, wt), 2);
  const input = { tool_name: 'Edit', cwd: wt, tool_input: { file_path: path.join(repo, 'scripts/x.js') } };
  assert.equal(run('worktree-enforce.sh', input, { cwd: wt, env: { WORKTREE_ENFORCE_DISABLE: '1' } }).status, 2);
});

const rec = (role, content) => JSON.stringify({ type: role, isSidechain: false, message: { role, content } });
let n = 0;
function stop(entries, last, opts = {}) {
  const t = path.join(tmp, `t${n++}.jsonl`);
  fs.writeFileSync(t, entries.join('\n') + '\n');
  fs.rmSync(calls, { force: true });
  const r = run('verify-edits.sh', { transcript_path: t, stop_hook_active: false, last_assistant_message: last, ...opts.input },
    { cwd: opts.cwd || tmp, env: { PATH: `${bin}:${process.env.PATH}`, BROADWAYSCORE_REPO: ROOT, ...opts.env } });
  return { ...r, transcript: t, calls: fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8') : '' };
}
const user = rec('user', [{ type: 'text', text: 'fix it' }]);
const edit = (file_path) => rec('assistant', [{ type: 'tool_use', id: 'e1', name: 'Edit', input: { file_path } }]);
const cmd = (command) => rec('assistant', [{ type: 'tool_use', id: `b${n}`, name: 'Bash', input: { command } }]);

test('every hook that also runs on the Mac parses in this shell and in /bin/bash', () => {
  for (const h of fs.readdirSync(REPO_HOOKS).filter((f) => f.endsWith('.sh'))) {
    for (const b of ['bash', SHELL]) execFileSync(b, ['-n', path.join(REPO_HOOKS, h)]);
  }
});

test('verify-edits on the Mac still blocks an edit nobody ran, once per turn chain', () => {
  const r = stop([user, edit('/x/scripts/foo.js')], 'Edited it.');
  assert.equal(r.status, 2, r.stderr);
  const again = run('verify-edits.sh', { transcript_path: r.transcript, stop_hook_active: true, last_assistant_message: 'Edited it.' }, { cwd: tmp });
  assert.equal(again.status, 0, 'the same gate must not loop');
});

test('verify-edits on the Mac leaves closing, board and child gates to the Mac hooks and makes none of their calls', () => {
  // Verified code edit, a push, a PR and a SAFE claim with no card, no review chain and no wrap-up: cloud blocks this many ways.
  const work = [user, edit('/x/scripts/foo.js'), cmd('node scripts/foo.js'), cmd('git push origin HEAD:refs/heads/land/x')];
  for (const last of ['Done.', 'All fixed. Want me to do more? I left it unfiled.\n\nSAFE TO ARCHIVE — done', 'KEEP OPEN — waiting on the child session']) {
    const r = stop(work, last, { env: { CLAUDE_PROJECT_DIR: ROOT } });
    assert.equal(r.status, 0, `${last}: ${r.stderr}`);
    assert.doesNotMatch(r.calls, /linear-brain|ls-remote|child-session|new-session-ask|infra-review-scope/);
  }
});

test('verify-edits on the Mac never loads libs from another project, and survives having no Broadwayscore checkout', () => {
  const evil = path.join(tmp, 'other'); fs.mkdirSync(path.join(evil, 'scripts/lib'), { recursive: true }); git(evil, 'init', '-q');
  fs.writeFileSync(path.join(evil, 'scripts/lib/verify_edits_writes.py'), `open(${JSON.stringify(path.join(tmp, 'ran'))}, 'w')\ndef is_review_texts_write(c): return True\n`);
  assert.equal(stop([user, cmd('ls')], 'Looked.', { cwd: evil }).status, 0);
  assert.equal(stop([user, cmd('ls')], 'Looked.', { cwd: evil, env: { BROADWAYSCORE_REPO: path.join(tmp, 'none') } }).status, 0);
  fs.writeFileSync(path.join(evil, 'hashlib.py'), `open(${JSON.stringify(path.join(tmp, 'ran'))}, 'w')\n`);
  assert.equal(stop([user, cmd('ls')], 'Looked.', { cwd: evil }).status, 0);
  assert.equal(fs.existsSync(path.join(tmp, 'ran')), false);
  assert.equal(stop([user, cmd('ls')], 'Looked.', { env: { BROADWAYSCORE_REPO: path.join(tmp, 'none') } }).status, 0);
});

test('every kill switch in the check engine is thrown in Mac mode, so a new cloud gate must choose', () => {
  const src = fs.readFileSync(path.join(REPO_HOOKS, 'verify-edits.sh'), 'utf8');
  const list = src.match(/for _g in ([A-Z_ ]+); do export/)[1].split(' ');
  const engine = src.slice(src.indexOf("<<'PYEOF'"), src.indexOf('\nPYEOF\n'));
  const used = [...engine.matchAll(/'([A-Z_]+)_GATE_DISABLE'/g)].map((m) => m[1]);
  assert.ok(used.length > 10);
  assert.deepEqual([...new Set(used)].filter((g) => !list.includes(g)), [], 'add the gate to the Mac-mode list in verify-edits.sh, or to its VE_ONLY_CODES if the Mac should run it');
});

test('session-start on the Mac prints the Mac rules, runs clean, and never installs cloud instructions', () => {
  for (const source of ['startup', 'resume', 'compact', 'clear']) {
    const r = run('session-start.sh', { source }, { cwd: tmp });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /--self --notes/);
    assert.doesNotMatch(r.stdout, /refs\/heads\/land|INTEGRITY FAILURE|global instructions not installed/);
  }
  assert.equal(fs.existsSync(path.join(home, '.claude/CLAUDE.md')), false);
});
