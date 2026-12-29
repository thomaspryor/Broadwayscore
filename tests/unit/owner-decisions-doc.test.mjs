// Design choices the owner had already made lived only in one Claude project's private memory, so
// board workers, Codex and visual QA kept bringing rejected looks back (BRO-9939).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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

test('two threads can each add a row without refusing a landing, and no row appears twice', () => {
  const attr = execFileSync('git', ['check-attr', 'merge', '--', DOC], { cwd: ROOT, encoding: 'utf8' });
  assert.match(attr, /merge: union/, `${DOC} needs merge=union in .gitattributes`);
  const names = rows().map((r) => r[0]);
  assert.deepEqual(names.filter((n, i) => names.indexOf(n) !== i), [], 'the same row is in the table twice');
});

test('the tests it names exist', () => {
  for (const [, p] of read(DOC).matchAll(/`((?:tests|scripts)\/[\w./-]+)`/g)) {
    assert.ok(fs.existsSync(path.join(ROOT, p)), `${DOC} names ${p}, which does not exist`);
  }
});

test('visual decisions keep full review evidence and only ask about unapproved changes', () => {
  for (const dir of ['.claude', '.agents']) {
    const file = dir + '/skills/visual-qa/SKILL.md';
    const source = read(file);
    const header = source.match(/^description: .*$/m)?.[0];
    const step = source.match(/^### 4\. [\s\S]*?(?=^## What the user)/m)?.[0];
    assert.ok(header && step, file);
    const text = step.replace(/\s+/g, ' ');
    assert.doesNotMatch(source, /share manifest with user|paste the manifest|owner is still asked every time|any plain (yes|affirmative)|blocks pushes without APPROVED|Look good\? Reply/i);
    assert.match(header, /full size.*inline.*Step 5.*fix-only/);
    assert.match(text, /Visual QA — branch .*Element crops .*Overflow findings:.*Outside look:.*ChatGPT.*Gemini/);
    assert.match(text, /name the page.*preview from a live result.*screenshot inline.*link the full-size view.*owner can open/);
    assert.match(text, /Routine sign-off for one item only.*only when Step 5.*Reply "yes" to ship only.*Never use this single-item prompt for a group.*Only when there is a choice.*DECISION NEEDED:.*each choice.*benefit and downside/);
    assert.match(text, /recommendation and why.*plain affirmative.*Without approval.*on hold/);
    assert.match(text, /Never infer approval for another item.*continue independent work/);
    assert.match(text, /### 5\. .*missing, failed or stale.*rerun.*--self-clear .*--range=.*--verdict=.*exit 0.*"allowed":true/);
    assert.match(text, /--explain.*never.*disabled.*unclear.*do not ask again.*STOP.*plain affirmative/);
    assert.match(text, /bare yes.*separate choices.*changed evidence/);
    assert.match(text, /demo-only.*scope separately.*does not authorize release/);
    assert.match(source, /only collects evidence.*Step 5/);
    assert.match(source, /ship immediately for: <reason>.*one-shot override/);
    assert.match(source, /NO-VERIFY: <specific reason>/);
  }
});
