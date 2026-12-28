// BRO-7723: worktree-enforce.sh must not read a redirect that only appears inside
// quoted prose or a heredoc body as a write, and must still block real writes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { spawnSyncStdinFile } from '../../tests/helpers/spawn-stdin-file.mjs';
import { mkdtempSync, mkdirSync, copyFileSync, realpathSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HOOK = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '.claude', 'hooks', 'worktree-enforce.sh');
// realpath: macOS tmpdir is a symlink, and the hook compares against git's physical toplevel.
const repo = realpathSync(mkdtempSync(join(tmpdir(), 'wt-enforce-')));
execFileSync('git', ['init', '-q', repo]);
mkdirSync(join(repo, 'scripts'));
// The hook only enforces in a repo that carries it (BRO-9156 retro): give the temp repo the marker.
mkdirSync(join(repo, '.claude', 'hooks'), { recursive: true });
copyFileSync(HOOK, join(repo, '.claude', 'hooks', 'worktree-enforce.sh'));
// A second repo without the hook (like BroadwayScorecard-app, which works on main).
const other = realpathSync(mkdtempSync(join(tmpdir(), 'wt-other-')));
execFileSync('git', ['init', '-q', other]);
mkdirSync(join(other, 'scripts'));
// A linked worktree, for the "cd <worktree> && <write>" cases (relative target after a cd).
const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
execFileSync('git', ['-C', repo, 'commit', '-q', '--allow-empty', '-m', 'init'], { env: gitEnv });
const wt = join(repo, '.claude', 'worktrees', 'w');
execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', wt], { env: gitEnv });
mkdirSync(join(wt, 'scripts'));
const home = mkdtempSync(join(tmpdir(), 'wt-home-')); // no ~/.claude/hooks copy -> no self-skip

function run(command, tool = 'Bash') {
  const input = JSON.stringify(tool === 'Bash' ? { tool_name: 'Bash', tool_input: { command } } : { tool_name: tool, tool_input: { file_path: command } });
  const env = { ...process.env, HOME: home, PLANNING_TIER_MODE: 'off' };
  delete env.WORKTREE_ENFORCE_DISABLE;
  return spawnSyncStdinFile('bash', [HOOK], { input, cwd: repo, env, encoding: 'utf8' }).status;
}

const CASES = [
  // [name, command, expected exit]
  ['plain redirect into scripts/', 'echo hi > scripts/x.js', 2],
  ['quoted single-token target', 'echo hi > "scripts/x.js"', 2],
  ['redirect after quoted prose arg', 'echo "a b" > scripts/x.js', 2],
  ['sed -i with spaced expression', "sed -i 's/a b/c/' scripts/x.js", 2],
  ['cp into scripts/', 'cp /tmp/a scripts/x.js', 2],
  ['heredoc written to scripts/', "cat > scripts/x.js <<'EOF'\nhello\nEOF", 2],
  ['redirect named in --notes prose', 'node a.js --notes "redirect output > scripts/foo.js was the bug"', 0],
  ['cp named in single-quoted prose', "node a.js --notes 'then cp a scripts/b.js broke it'", 0],
  ['redirect inside heredoc body', "python3 - <<'EOF'\nprint('x > scripts/y.js')\nEOF", 0],
  ['tee inside heredoc body, unquoted marker', 'cat <<EOF\nrun | tee scripts/z.js\nEOF', 0],
  // ship-check findings: mixed quote kinds, quoted code, empty heredoc body
  ['apostrophe inside double quotes', "echo \"don't\" > scripts/a.js; echo 'x'", 2],
  ['commit message with apostrophe', "git commit -m \"don't\" && echo hi > scripts/a.js && echo 'ok'", 2],
  ['stray double quote inside single quotes', 'echo \'he said "hi\' > scripts/x.js; echo "a b"', 2],
  ['sed expression with a double quote', 'sed -i \'s/"//g\' scripts/x.js && echo "done now"', 2],
  ['bash -c with a write', 'bash -c "echo hi > scripts/x.js"', 2],
  ['sh -c single-quoted write', "sh -c 'echo hi > scripts/x.js'", 2],
  ['write inside $( ) in a quoted string', 'echo "$(echo hi > scripts/x.js) ok"', 2],
  ['empty heredoc then a real write', 'cat <<EOF > /tmp/a\nEOF\necho hi > scripts/x.js\ncat <<EOF\nx\nEOF', 2],
  // A relative target after a leading cd resolves against the cd target, not the session cwd.
  ['cd into a worktree then sed -i', `cd ${wt} && sed -i 's/a/b/' scripts/x.js`, 0],
  // BRO-7783: the exact reported shape, a heredoc write after a leading cd.
  ['cd into a worktree then heredoc write', `cd ${wt} && cat > scripts/x.js <<'EOF'\nhello\nEOF`, 0],
  ['cd into the main checkout then heredoc write', `cd ${repo} && cat > scripts/x.js <<'EOF'\nhello\nEOF`, 2],
  ['cd into a worktree then redirect', `cd ${wt} && echo hi > scripts/x.js`, 0],
  ['cd into the main checkout then sed -i', `cd ${repo} && sed -i 's/a/b/' scripts/x.js`, 2],
  ['cd into a worktree, absolute main-checkout target', `cd ${wt} && echo hi > ${repo}/scripts/x.js`, 2],
  // Unnormalized paths must not dodge the scope check (review finding, 2026-11-18).
  ['dot-slash relative target in the main checkout', 'echo hi > ./scripts/x.js', 2],
  ['cd . then sed -i in the main checkout', "cd . && sed -i 's/a/b/' scripts/x.js", 2],
  ['cd with an empty quoted path', 'cd "" && echo hi > scripts/x.js', 2],
  ['read-only grep', 'grep -n foo scripts/x.js', 0],
  // BRO-9156 retro: another repo's main checkout (no hook of its own) is not this rule's business.
  ['redirect into another repo without the hook', `echo hi > ${other}/scripts/x.js`, 0],
  ['cd into another repo then sed -i', `cd ${other} && sed -i 's/a/b/' scripts/x.js`, 0],
  ['other-repo write, then a main-checkout write', `echo a > ${other}/scripts/x.js; echo b > ${repo}/scripts/x.js`, 2],
];

for (const [name, cmd, want] of CASES) {
  test(name, () => assert.equal(run(cmd), want));
}
test('Edit in another repo without the hook', () => assert.equal(run(join(other, 'scripts', 'x.js'), 'Edit'), 0));
test('Edit in the main checkout', () => assert.equal(run(join(repo, 'scripts', 'x.js'), 'Edit'), 2));


test('protected Git removals and both sides of a move use the shared checkout rule', () => {
  for (const command of [
    'git rm scripts/x.js',
    'git\trm\tscripts/x.js',
    'git   mv   scripts/x.js   data/x.js',
    'cd scripts && git rm x.js',
    'cd scripts && git -C .. mv data/x.js scripts/y.js',
    'git rm --cached -rf -- scripts',
    'git rm -- "scripts/with two words.js"',
    "git rm README.md 'src/with spaces.ts'",
    'git rm -fq --ignore-unmatch --sparse ./supabase/x.sql',
    'git rm -r .github/workflows',
    'git rm -- scripts/-name.js',
    'git mv -fk scripts/x.js README.md',
    'git mv README.md scripts/x.js',
    'git mv README.md scripts/',
    'git mv data/CLAUDE.md .',
    'git mv data/a.md data/package.json .',
    'git -C scripts rm x.js',
    'cd "' + wt + '" && git -C "' + repo + '" rm scripts/x.js',
    'cd scripts && git -C .. rm scripts/x.js',
    'cd "' + wt + '" && git rm "' + repo + '/scripts/x.js"',
    'git rm --dry-run scripts/x.js && echo yes > scripts/check.js',
  ]) assert.equal(run(command), 2, command);
});

test('protected Git check leaves worktrees, dry runs, prose and unknown contexts alone', () => {
  for (const command of [
    'git rm --dry-run scripts/x.js',
    'git rm -rnf scripts/x.js',
    'git mv -vn README.md scripts/x.js',
    'git rm -- README.md',
    'git mv data/a.json data/b.json',
    'git -C "' + wt + '" rm scripts/x.js',
    'cd "' + wt + '" && git rm scripts/x.js',
    'cd scripts && git -C "' + wt + '" rm scripts/x.js',
    'cd "' + other + '" && git rm scripts/x.js',
    'git -C missing rm scripts/x.js',
    'git -C',
    'git -C rm scripts/x.js',
    'cd missing && git mv scripts/x.js data/x.js',
    'echo "git rm scripts/x.js"',
    "cat <<'EOF'\ngit rm scripts/x.js\nEOF",
    'git rm "scripts/broken.js',
    'git rm --unknown scripts/x.js',
    'git mv scripts/only-source',
    'git rm "$VAR/scripts/x.js"',
  ]) assert.equal(run(command), 0, command);
});

test('protected Git target reader preserves literal operands without running commands', () => {
  const helper = join(dirname(HOOK), '..', '..', 'scripts', 'lib', 'worktree-git-targets.mjs');
  const paths = input => {
    const result = spawnSyncStdinFile(process.execPath, [helper], { input, cwd: repo, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout ? result.stdout.trimEnd().split('\n') : [];
  };
  assert.deepEqual(paths('git rm -fq --cached "scripts/two words" -r -- -file.js'), [
    join(repo, 'scripts', 'two words'), join(repo, '-file.js'),
  ]);
  assert.deepEqual(paths("git mv -fk --verbose 'data/one two' data/other ."), [
    join(repo, 'data/one two'), join(repo, 'data/other'), repo, join(repo, 'one two'), join(repo, 'other'),
  ]);
  assert.deepEqual(paths('cd "' + wt + '" && git -C scripts rm -- --dry-run'),
    [join(wt, 'scripts', '--dry-run')]);
  for (const cmd of [
    'git rm -qn scripts/file', 'git mv --dry-run src/a scripts/b',
    'git rm --pathspec-from-file scripts/file', 'git rm --pathspec-from-file=scripts/file',
    'git rm ":(top)scripts/file"', 'git rm "scripts/file', 'git rm scripts/*',
    'git rm $DIR/a', 'git rm scripts/a; false', 'git rm scripts/a && false',
    'git rm scripts/a\nfalse', 'git rm scripts/a | cat', 'git rm scripts/a >scripts/file',
    'git rm ' + 'a'.repeat(131073),
  ]) assert.deepEqual(paths(cmd), [], cmd.slice(0, 80));
});

test('protected Git directory operations check ancestors only when removing or moving them', () => {
  mkdirSync(join(repo, '.github', 'workflows'), { recursive: true });
  for (const name of ['scripts', 'src', 'supabase', '.github/workflows']) {
    for (const cmd of ['rm ' + name, 'rm -r ' + name, 'mv ' + name + ' old']) {
      assert.equal(run('git ' + cmd), 2, cmd);
      assert.equal(run('git -C "' + wt + '" ' + cmd), 0, cmd);
    }
  }
  for (const cmd of [
    'git rm -r .',
    'git rm --cached -r .',
    'git rm -r -- .github',
    'git -C .github rm -r .',
    'git mv .github old',
    'cd "' + wt + '" && git -C "' + repo + '" rm -r .',
  ]) assert.equal(run(cmd), 2, cmd);
  for (const cmd of [
    'git rm -rn .',
    'git mv -n .github old',
    'git mv docs/a.md .',
    'git mv docs/a.md .github',
    'git -C "' + other + '" rm scripts/x.js',
    'git -C "' + wt + '" rm -r .',
    'cd "' + wt + '" && git rm -r .github',
  ]) assert.equal(run(cmd), 0, cmd);
});

test('protected Git moves keep sources even when the destination is a symlink', () => {
  symlinkSync('.', join(repo, 'to-root'));
  symlinkSync('scripts', join(repo, 'to-scripts'));
  symlinkSync('loop', join(repo, 'loop'));
  symlinkSync('missing', join(repo, 'dangling'));
  for (const dest of ['loop', 'dangling', 'to-root', 'loop/', 'dangling/']) {
    assert.equal(run('git mv -f scripts/x.js ' + dest), 2, dest);
  }
  // Git replaces the final symlink itself. It follows a link supplied to -C.
  assert.equal(run('git mv -f data/CLAUDE.md to-root'), 0);
  assert.equal(run('git -C to-root mv data/CLAUDE.md .'), 2);
  assert.equal(run('git -C loop rm scripts/x.js'), 0);
  assert.equal(run('git mv -f docs/x.js to-scripts'), 0);
  // A trailing separator survives Git's lexical normalization. With a slash
  // the same link is a destination directory, so check the resulting path.
  for (const end of ['/', '/.', '/scripts/..', '/missing/..', '//']) {
    assert.equal(run('git mv -f docs/CLAUDE.md to-root' + end), 2, end);
    assert.equal(run('git mv -f docs/x.js to-scripts' + end), 2, end);
    assert.equal(run('git mv -fn docs/x.js to-scripts' + end), 0, end);
  }
});

test('protected Git -C follows links before dot-dot, while shell cd is logical', () => {
  symlinkSync(join(wt, 'scripts'), join(repo, 'to-branch'));
  symlinkSync(join(repo, 'scripts'), join(wt, 'to-main'));
  for (const op of ['rm scripts/x.js', 'mv scripts/x.js docs/x.js']) {
    assert.equal(run('git -C to-branch/.. ' + op), 0, op);
    assert.equal(run('cd to-branch/.. && git ' + op), 2, op);
    assert.equal(run('cd "' + wt + '" && git -C to-main/.. ' + op), 2, op);
    assert.equal(run('cd "' + wt + '/to-main/.." && git ' + op), 0, op);
  }
});
