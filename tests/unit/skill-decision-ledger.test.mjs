// BRO-8775: two checklist steps borrowed from owner-shared skill ideas
// (/assumption-audit and /prove-it). This keeps them from being edited out:
// the decision ledger in /right-problem (reused by /plan-review), and the
// "See it yourself" proof line in /wrap-up's owner message.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('/right-problem has a decision ledger that splits DEFAULT from OWNER CALL', () => {
  const t = read('.claude/commands/right-problem.md');
  assert.match(t, /### Phase 5b: Decision ledger/);
  assert.match(t, /\bDEFAULT\b/);
  assert.match(t, /\bOWNER CALL\b/);
  // Defaults are named to the owner, not hidden; owner calls become the one DECISION NEEDED.
  assert.match(t, /Choices I made for you/);
  const ledger = t.indexOf('### Phase 5b');
  const decide = t.indexOf('### Phase 6');
  assert.ok(ledger > 0 && ledger < decide, 'ledger must come before Phase 6 (decide)');
});

test('/plan-review reuses the ledger in its owner summary and decision', () => {
  const t = read('.claude/commands/plan-review.md');
  assert.match(t, /Choices I made for you/);
  assert.match(t, /decision ledger/i);
  assert.match(t, /OWNER CALL/);
});

test('/second-opinion plan summary names the choices it made', () => {
  assert.match(read('.claude/commands/second-opinion.md'), /Choices I made for you/);
});

test('/wrap-up owner message carries a verified "See it yourself" line', () => {
  const t = read('.claude/commands/wrap-up.md');
  assert.match(t, /See it yourself:/);
  assert.match(t, /Nothing you can see changed/);
  // The link must be checked before it is given, or it is not proof.
  assert.match(t, /curl -s -o \/dev\/null -w '%\{http_code\}'/);
});

test('Codex copies carry the same steps', () => {
  assert.match(read('.agents/skills/right-problem/SKILL.md'), /Phase 5b: Decision ledger/);
  assert.match(read('.agents/skills/plan-review/SKILL.md'), /Choices I made for you/);
  assert.match(read('.agents/skills/wrap-up/SKILL.md'), /See it yourself:/);
});
