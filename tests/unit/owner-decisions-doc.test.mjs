// Design choices the owner had already made lived only in one Claude project's private memory, so
// board workers, Codex and visual QA kept bringing rejected looks back (BRO-9939).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DOC = 'docs/owner-design-decisions.md';
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const rows = () => read(DOC).split('\n').filter((l) => /^\| (?!Where|-)/.test(l)).map((l) => l.split('|').slice(1, -1).map((c) => c.trim()));

test('every place that judges a design reads the decisions file', () => {
  for (const f of ['CLAUDE.md', '.claude/skills/visual-qa/SKILL.md', '.claude/commands/ship-check.md']) {
    assert.ok(read(f).includes(DOC), `${f} no longer points at ${DOC}`);
  }
});

test('every decision says what was picked, what was rejected and what checks it', () => {
  assert.ok(rows().length >= 10);
  for (const r of rows()) {
    assert.equal(r.length, 4, `row "${r[0]}" needs 4 cells`);
    assert.ok(r.every(Boolean), `row "${r[0]}" has an empty cell`);
  }
});

test('the tests it names exist', () => {
  for (const [, p] of read(DOC).matchAll(/`((?:tests|scripts)\/[\w./-]+)`/g)) {
    assert.ok(fs.existsSync(path.join(ROOT, p)), `${DOC} names ${p}, which does not exist`);
  }
});
