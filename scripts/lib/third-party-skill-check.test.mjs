// BRO-9011: requires the real module (rule 15). A land that adds a new skill dir with
// executable or vendored files needs a SKILL-REVIEWED: line; markdown-only skills do not.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { judgeSkillAdds, thirdPartySkillWarnings } from './third-party-skill-check.mjs';

const REVIEW = 'SKILL-REVIEWED: outside https://github.com/example/skill read scripts/*.py and package.json, no network or cookie access';

test('new skill dir with scripts and node_modules is flagged without a review line', () => {
  const added = ['.claude/skills/evil/SKILL.md', '.claude/skills/evil/scripts/run.py', '.claude/skills/evil/node_modules/x/index.js'];
  const r = judgeSkillAdds({ added, messages: ['add a skill'] });
  assert.equal(r.flagged.length, 1);
  assert.equal(r.flagged[0].dir, '.claude/skills/evil');
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /SKILL-REVIEWED/);
});

test('a SKILL-REVIEWED line naming the skill clears it; short, template, other-skill and unnamed lines do not', () => {
  const added = ['.agents/skills/ok/run.sh'];
  assert.equal(judgeSkillAdds({ added, messages: ['x\n\nSKILL-REVIEWED: ok https://github.com/e/ok read run.sh, no network'] }).warnings.length, 0);
  assert.equal(judgeSkillAdds({ added, messages: ['SKILL-REVIEWED: ok fine'] }).warnings.length, 1);
  assert.equal(judgeSkillAdds({ added, messages: ['SKILL-REVIEWED: <source URL + what you checked, 20+ chars> ok'] }).warnings.length, 1);
  assert.equal(judgeSkillAdds({ added, messages: ['SKILL-REVIEWED: https://github.com/e/other read everything carefully'] }).warnings.length, 1);
  assert.equal(judgeSkillAdds({ added, messages: ['SKILL-REVIEWED: ok            '] }).warnings.length, 1);
});

test('markdown-only skill is not flagged', () => {
  const r = judgeSkillAdds({ added: ['.claude/skills/docs/SKILL.md', '.claude/skills/docs/reference/notes.md'], messages: [] });
  assert.equal(r.flagged.length, 0);
  assert.equal(r.warnings.length, 0);
});

test('a new script in any skill dir is flagged, including a dir that already exists, other languages, and one review does not clear a second skill', () => {
  for (const f of ['.claude/skills/visual-qa/helper.js', '.claude/skills/last30days/scripts/new.py', '.claude/skills/x/install.bash', '.claude/skills/x/tool.ts', '.claude/skills/x/node_modules/p/i.json']) {
    assert.equal(judgeSkillAdds({ added: [f], messages: [] }).warnings.length, 1, f);
  }
  const two = judgeSkillAdds({ added: ['.claude/skills/aa/a.py', '.claude/skills/bb/b.py'], messages: ['SKILL-REVIEWED: aa https://example.com/aa read a.py fully'] });
  assert.deepEqual(two.flagged.map((d) => d.dir), ['.claude/skills/bb']);
});

const { makeTmpDir } = createRequire(import.meta.url)('./tmpdir-for-tests.js');

function repo(t) {
  const d = makeTmpDir(t, 'skill-');
  const g = (...a) => execFileSync('git', a, { cwd: d, encoding: 'utf8', stdio: 'pipe' });
  g('init', '-q', '-b', 'main'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't');
  mkdirSync(path.join(d, '.claude/skills/mine'), { recursive: true });
  writeFileSync(path.join(d, '.claude/skills/mine/SKILL.md'), '# mine\n');
  g('add', '-A'); g('commit', '-q', '-m', 'base');
  g('switch', '-q', '-c', 'feat');
  return { d, g };
}
function addLast30daysShape(d) {
  for (const f of ['SKILL.md', 'scripts/last30days.py', 'scripts/lib/youtube_yt.py', 'node_modules/pkg/index.js']) {
    mkdirSync(path.dirname(path.join(d, '.claude/skills/outside', f)), { recursive: true });
    writeFileSync(path.join(d, '.claude/skills/outside', f), 'x\n');
  }
}

test('git dry-run: last30days-shaped add is flagged, then cleared by the review line', (t) => {
  const { d, g } = repo(t);
  addLast30daysShape(d);
  g('add', '-A'); g('commit', '-q', '-m', 'add outside skill');
  const flagged = thirdPartySkillWarnings({ base: 'main', src: 'feat', cwd: d });
  assert.equal(flagged.flagged[0].dir, '.claude/skills/outside');
  assert.equal(flagged.warnings.length, 1);
  g('commit', '-q', '--allow-empty', '-m', 'record review\n\n' + REVIEW);
  assert.equal(thirdPartySkillWarnings({ base: 'main', src: 'feat', cwd: d }).warnings.length, 0);
});

test('git dry-run: a branch adding only a markdown skill is not flagged; bad ref fails open', (t) => {
  const { d, g } = repo(t);
  mkdirSync(path.join(d, '.claude/skills/docsonly'), { recursive: true });
  writeFileSync(path.join(d, '.claude/skills/docsonly/SKILL.md'), '# d\n');
  g('add', '-A'); g('commit', '-q', '-m', 'docs skill');
  assert.equal(thirdPartySkillWarnings({ base: 'main', src: 'feat', cwd: d }).warnings.length, 0);
  assert.equal(thirdPartySkillWarnings({ base: 'nope', src: 'feat', cwd: d }).warnings.length, 0);
});

test('git dry-run: non-ASCII script names, renames into a new skill, and merge-only receipts do not evade it', (t) => {
  const { d, g } = repo(t);
  mkdirSync(path.join(d, '.claude/skills/uni'), { recursive: true });
  writeFileSync(path.join(d, '.claude/skills/uni/\u00e9.py'), 'x\n');
  g('add', '-A'); g('commit', '-q', '-m', 'unicode name');
  assert.equal(thirdPartySkillWarnings({ base: 'main', src: 'feat', cwd: d }).flagged[0].files[0], '.claude/skills/uni/\u00e9.py');
  // existing markdown-only skill "mine" gains a script later
  writeFileSync(path.join(d, '.claude/skills/mine/run.sh'), 'echo hi\n');
  g('add', '-A'); g('commit', '-q', '-m', 'script into existing skill');
  const dirs = thirdPartySkillWarnings({ base: 'main', src: 'feat', cwd: d }).flagged.map((x) => x.dir).sort();
  assert.deepEqual(dirs, ['.claude/skills/mine', '.claude/skills/uni']);
});

test('review line must lead with the skill name (no substring clearing) and extensionless +x files are flagged', () => {
  const r = judgeSkillAdds({ added: ['.claude/skills/foo-bar/a.py', '.claude/skills/foo/b.py'], messages: ['SKILL-REVIEWED: foo-bar https://github.com/org/foo-bar read a.py'] });
  assert.deepEqual(r.flagged.map((d) => d.dir), ['.claude/skills/foo']);
  assert.equal(judgeSkillAdds({ added: ['.claude/skills/evil/bin/run'], messages: [], execMode: ['.claude/skills/evil/bin/run'] }).warnings.length, 1);
  assert.equal(judgeSkillAdds({ added: ['.claude/skills/evil/bin/run'], messages: [] }).warnings.length, 0);
});

test('git dry-run: extensionless executable-mode file is flagged', (t) => {
  const { d, g } = repo(t);
  mkdirSync(path.join(d, '.claude/skills/xm/bin'), { recursive: true });
  writeFileSync(path.join(d, '.claude/skills/xm/bin/run'), '#!/bin/sh\necho\n', { mode: 0o755 });
  g('add', '-A'); g('commit', '-q', '-m', 'extensionless exec');
  assert.equal(thirdPartySkillWarnings({ base: 'main', src: 'feat', cwd: d }).flagged.some((x) => x.dir === '.claude/skills/xm'), true);
});
