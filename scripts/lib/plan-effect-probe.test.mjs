// BRO-9490: plan reviews must re-run the command behind any expected-effect number
// (the BRO-9446 plan expected ~431 gaps parked; built, it parked 0). Prompt-only rule by
// review decision (a record-plan gate never sees the plan text). This keeps it from being
// edited out, and keeps the ~/.claude mirror (claude-sync) from drifting when present.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('/plan-review Phase 0 requires re-running the command behind every expected number', () => {
  const t = read('.claude/commands/plan-review.md');
  const p0 = t.indexOf('### Phase 0');
  const p1 = t.indexOf('### Phase 1');
  const item = t.indexOf('5. **Is every expected-effect number backed by a command you just re-ran?**');
  assert.ok(p0 > 0 && item > p0 && item < p1, 'rule must sit inside Phase 0');
  const body = t.slice(item, p1);
  assert.match(body, /re-run it now/);
  assert.match(body, /UNVERIFIED: <number>/);
  assert.match(body, /TOP of Phase 3/);
});

test('/second-opinion Part 0 makes an unreproduced number a correctness blocker', () => {
  const t = read('.claude/commands/second-opinion.md');
  const part0 = t.indexOf('## PART 0');
  const part1 = t.indexOf('## PART 1');
  const item = t.indexOf('> 0d.');
  assert.ok(part0 > 0 && item > part0 && item < part1, '0d must sit inside Part 0');
  assert.match(t.slice(item, part1), /UNVERIFIED: <number>.*CORRECTNESS BLOCKER/);
});

test('Codex skill copies carry the same rule', () => {
  assert.match(read('.agents/skills/plan-review/SKILL.md'), /5\. \*\*Is every expected-effect number backed by a command you just re-ran\?\*\*[^\n]*UNVERIFIED: <number>/);
  assert.match(read('.agents/skills/second-opinion/SKILL.md'), /> 0d\.[^\n]*UNVERIFIED: <number>[^\n]*CORRECTNESS BLOCKER/);
});

test('user-level mirrors (claude-sync) match the repo copies when present', (t) => {
  for (const f of ['plan-review.md', 'second-opinion.md']) {
    const mirror = path.join(os.homedir(), '.claude', 'commands', f);
    if (!fs.existsSync(mirror)) { t.diagnostic(`no mirror at ${mirror} (CI): skipped`); continue; }
    assert.ok(fs.readFileSync(mirror, 'utf8') === read(`.claude/commands/${f}`), `${mirror} drifted from the repo copy (copy the repo file over it)`);
  }
});
