// BRO-9352: Claude Code loads a nested CLAUDE.md into context whenever a session reads a file in
// its folder, re-attaches it after every compaction, and loads each worktree's copy separately.
// .github/workflows/CLAUDE.md (~127KB, ~32K tokens) did that to the BRO-9351 worker until
// autocompact thrashed and the session died. Any nested CLAUDE.md this big must be listed in
// .claude/settings.json claudeMdExcludes (read it on demand by grepping the section you need).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const MAX_AUTOLOAD_CHARS = 40000; // root CLAUDE.md is ~14K; anything near 3x that is a reference, not rules

function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      i++;
      if (glob[i + 1] === '/') { re += '(?:.*/)?'; i++; } else re += '.*'; // **/ keeps the segment boundary
    }
    else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

export function oversizedUnexcluded(files, excludes, sizeOf) {
  const res = excludes.map(globToRegExp);
  return files
    .filter((f) => f !== 'CLAUDE.md' && sizeOf(f) > MAX_AUTOLOAD_CHARS)
    .filter((f) => !(res.some((r) => r.test(`/home/user/Broadwayscore/${f}`)) && res.some((r) => r.test(`/home/user/Broadwayscore/.claude/worktrees/w/${f}`))));
}

const settings = JSON.parse(fs.readFileSync(path.join(ROOT, '.claude', 'settings.json'), 'utf8'));
const tracked = execFileSync('git', ['ls-files', '*CLAUDE.md'], { cwd: ROOT, encoding: 'utf8' }).split('\n').filter(Boolean);
const sizeOf = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8').length;

test('every nested CLAUDE.md over 40K chars is excluded from auto-load (BRO-9352)', () => {
  assert.ok(tracked.includes('.github/workflows/CLAUDE.md'), 'fixture: the workflow reference exists');
  assert.deepEqual(oversizedUnexcluded(tracked, settings.claudeMdExcludes || [], sizeOf), []);
});

test('excludes stay scoped to this repo, never another repo in a multi-repo session', () => {
  const res = (settings.claudeMdExcludes || []).map(globToRegExp);
  for (const other of ['/home/user/BroadwayScorecard-app/.github/workflows/CLAUDE.md', '/home/user/NotBroadwayscore/.github/workflows/CLAUDE.md', '/home/user/broadway-scorecard-data/CLAUDE.md']) {
    assert.ok(!res.some((r) => r.test(other)), `${other} must still load`);
  }
});

test('the guard catches an oversized nested CLAUDE.md with no exclude', () => {
  const big = () => MAX_AUTOLOAD_CHARS + 1;
  assert.deepEqual(oversizedUnexcluded(['CLAUDE.md', 'a/CLAUDE.md'], [], big), ['a/CLAUDE.md']);
  assert.deepEqual(oversizedUnexcluded(['a/CLAUDE.md'], ['**/Broadwayscore/a/CLAUDE.md', '**/Broadwayscore/.claude/worktrees/*/a/CLAUDE.md'], big), []);
  assert.deepEqual(oversizedUnexcluded(['a/CLAUDE.md'], ['**/Broadwayscore/a/CLAUDE.md'], big), ['a/CLAUDE.md'], 'a worktree copy must be excluded too');
  assert.deepEqual(oversizedUnexcluded(['CLAUDE.md'], [], big), [], 'the root file is the rulebook and always loads');
});
