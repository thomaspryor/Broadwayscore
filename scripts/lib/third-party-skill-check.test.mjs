// BRO-9011: requires the real module (rule 15). A land that adds a new skill dir with
// executable or vendored files needs a SKILL-REVIEWED: line; markdown-only skills do not.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { judgeSkillAdds, thirdPartySkillWarnings, GRANDFATHERED } from './third-party-skill-check.mjs';

const REVIEW = 'SKILL-REVIEWED: https://github.com/example/skill read scripts/*.py and package.json, no network or cookie access';

test('new skill dir with scripts and node_modules is flagged without a review line', () => {
  const added = ['.claude/skills/evil/SKILL.md', '.claude/skills/evil/scripts/run.py', '.claude/skills/evil/node_modules/x/index.js'];
  const r = judgeSkillAdds({ added, messages: ['add a skill'] });
  assert.equal(r.flagged.length, 1);
  assert.equal(r.flagged[0].dir, '.claude/skills/evil');
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /SKILL-REVIEWED/);
});

test('a SKILL-REVIEWED line of 20+ chars clears it; a short one does not', () => {
  const added = ['.agents/skills/ok/run.sh'];
  assert.equal(judgeSkillAdds({ added, messages: ['x\n\n' + REVIEW] }).warnings.length, 0);
  assert.equal(judgeSkillAdds({ added, messages: ['SKILL-REVIEWED: looks ok'] }).warnings.length, 1);
});

test('markdown-only skill is not flagged', () => {
  const r = judgeSkillAdds({ added: ['.claude/skills/docs/SKILL.md', '.claude/skills/docs/reference/notes.md'], messages: [] });
  assert.equal(r.flagged.length, 0);
  assert.equal(r.warnings.length, 0);
});

test('files added to an existing skill dir and grandfathered last30days are not flagged', () => {
  const added = ['.claude/skills/visual-qa/helper.js', '.claude/skills/last30days/scripts/new.py'];
  assert.ok(GRANDFATHERED.has('.claude/skills/last30days'));
  assert.equal(judgeSkillAdds({ added, existingDirs: new Set(['.claude/skills/visual-qa']), messages: [] }).warnings.length, 0);
});

function repo() {
  const d = mkdtempSync(path.join(tmpdir(), 'skill-'));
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

test('git dry-run: last30days-shaped add is flagged, then cleared by the review line', () => {
  const { d, g } = repo();
  addLast30daysShape(d);
  g('add', '-A'); g('commit', '-q', '-m', 'add outside skill');
  const flagged = thirdPartySkillWarnings({ base: 'main', src: 'feat', cwd: d });
  assert.equal(flagged.flagged[0].dir, '.claude/skills/outside');
  assert.equal(flagged.warnings.length, 1);
  g('commit', '-q', '--allow-empty', '-m', 'record review\n\n' + REVIEW);
  assert.equal(thirdPartySkillWarnings({ base: 'main', src: 'feat', cwd: d }).warnings.length, 0);
});

test('git dry-run: a branch adding only a markdown skill is not flagged; bad ref fails open', () => {
  const { d, g } = repo();
  mkdirSync(path.join(d, '.claude/skills/docsonly'), { recursive: true });
  writeFileSync(path.join(d, '.claude/skills/docsonly/SKILL.md'), '# d\n');
  g('add', '-A'); g('commit', '-q', '-m', 'docs skill');
  assert.equal(thirdPartySkillWarnings({ base: 'main', src: 'feat', cwd: d }).warnings.length, 0);
  assert.equal(thirdPartySkillWarnings({ base: 'nope', src: 'feat', cwd: d }).warnings.length, 0);
});
