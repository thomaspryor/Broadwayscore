import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import guidance from '../../scripts/lib/guidance-refs.js';

const { auditGuidance, findSkillNameProblems, findTextProblems } = guidance;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

test('the instruction files point only at skills, files and commands that exist (BRO-9626)', () => {
  assert.deepEqual(auditGuidance(ROOT), []);
});

test('a lowercase skill.md is caught: Claude Code on Linux never loads it', () => {
  assert.equal(findSkillNameProblems([{ name: 'visual-qa', files: ['skill.md'] }]).length, 1);
  assert.equal(findSkillNameProblems([{ name: 'visual-qa', files: ['SKILL.md'] }]).length, 0);
});

test('a missing path, an unknown command and an old Next.js version are caught', () => {
  const check = (text) => findTextProblems({ file: 'x.md', text, exists: (p) => p === 'scripts/a.js', commands: new Set(['ship-check']), nextMajor: 16, routes: new Set(['west-end']) });
  assert.equal(check('run scripts/a.js then `/ship-check` on Next.js 16').length, 0);
  assert.equal(check('run scripts/gone.js').length, 1);
  assert.equal(check('then `/build-check`').length, 1);
  assert.equal(check('Run /build-check, then commit').length, 1);
  assert.equal(check('the /west-end page, or `/west-end`').length, 0);
  assert.equal(check('Next.js 14 static').length, 1);
});
