// BRO-8686: REVIEW.md is the list of product rules every code reviewer checks (Claude Code's
// /code-review reads it natively; /ship-check's Claude and Codex reviewers are told to read it;
// Gemini cannot open files, so scripts/gemini/review.js prepends it for --caller=ship-check).
// This pins that the file exists and is tracked, keeps its sections, points only at files that
// still exist, stays under the limit that makes Claude Code skip it, and still reaches Gemini.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const REL = 'REVIEW.md';
const require = createRequire(import.meta.url);
const { reviewRulesFor } = require(path.join(ROOT, 'scripts/gemini/review.js'));

const text = () => fs.readFileSync(path.join(ROOT, REL), 'utf8');

test('REVIEW.md exists and is not gitignored', () => {
  assert.ok(fs.existsSync(path.join(ROOT, REL)), `${REL} is missing`);
  const { status } = spawnSync('git', ['check-ignore', '-q', '--no-index', REL], { cwd: ROOT, stdio: 'ignore' });
  assert.ok(status === 0 || status === 1, `git check-ignore failed (exit ${status})`);
  assert.equal(status, 1, `${REL} is gitignored`);
});

test('REVIEW.md keeps the sections reviewers are told to use', () => {
  const t = text();
  for (const h of ['## What Important means here', '## Always check', '## Do not report', '## Sources']) {
    assert.ok(t.includes(h), `${REL} lost its "${h}" section`);
  }
});

test('REVIEW.md stays under the Markdown-link limit (over 64 makes Claude Code skip the whole file)', () => {
  const links = (text().match(/\]\([^)]*\)/g) || []).length;
  assert.ok(links < 64, `${REL} has ${links} Markdown links`);
});

test('every file in the Sources list still exists', () => {
  const t = text();
  const sources = t.slice(t.indexOf('## Sources')).split('\n').filter((l) => l.startsWith('- ')).map((l) => l.slice(2).trim());
  assert.ok(sources.length >= 3, 'Sources list is empty');
  for (const s of sources) assert.ok(fs.existsSync(path.join(ROOT, s)), `${REL} points at ${s}, which no longer exists`);
});

test('Gemini ship-check reviews get REVIEW.md; plan reviews do not', () => {
  const ship = reviewRulesFor('ship-check', ROOT);
  assert.equal(ship.status, 'REVIEW.md');
  assert.ok(ship.text.includes('## Always check'), 'ship-check prompt lacks the rules');
  const plan = reviewRulesFor('plan-review', ROOT);
  assert.deepEqual(plan, { text: '', status: 'n/a' });
});

test('a run from a subdirectory still finds REVIEW.md at the repo root', () => {
  assert.equal(reviewRulesFor('ship-check', path.join(ROOT, 'scripts', 'gemini')).status, 'REVIEW.md');
});

test('a missing REVIEW.md is reported, not silently dropped', () => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'review-md-'));
  try {
    assert.deepEqual(reviewRulesFor('ship-check', empty), { text: '', status: 'missing' });
  } finally {
    fs.rmSync(empty, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('the ship-check reviewer prompts still point at REVIEW.md', () => {
  const md = fs.readFileSync(path.join(ROOT, '.claude/commands/ship-check.md'), 'utf8');
  assert.ok(/10\. Read `REVIEW\.md` at the repo root/.test(md), 'Claude reviewer (reviewer 1) no longer reads REVIEW.md');
  assert.ok(/PROJECT RULES \(BRO-8686\):\*\* read REVIEW\.md/.test(md), 'Codex reviewer (reviewer 3) no longer reads REVIEW.md');
  assert.ok(/append `cat REVIEW\.md`/.test(md), 'gpt-5.4-mini fallback no longer gets REVIEW.md');
});
