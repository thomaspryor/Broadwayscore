// Claude decides on its own whether to run a command or skill from its description line.
// Without one it sees the file's first sentence, and ten of ours opened with a slogan
// ("The bugs that ship to production are ...") that never said when to run them (BRO-9940).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import guidance from '../../scripts/lib/guidance-refs.js';

const { findDescriptionProblems, auditDescriptions } = guidance;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

test('every command and skill says when to use it', () => {
  assert.deepEqual(auditDescriptions(ROOT), []);
});

test('a missing description and a slogan are both caught', () => {
  const check = (text) => findDescriptionProblems({ file: 'x.md', text });
  assert.match(check('The bugs that ship are the ones that pass.\n')[0], /no description/);
  assert.match(check('---\nname: x\n---\nbody')[0], /no description/);
  assert.match(check('---\ndescription: "Two reviewers find the bugs."\n---\nbody')[0], /does not say when/);
  assert.deepEqual(check('---\ndescription: "Use after finishing a change, before landing it."\n---\nbody'), []);
  assert.deepEqual(check('---\ndescription: TRIGGER when: the owner asks for X\n---\nbody'), []);
});
