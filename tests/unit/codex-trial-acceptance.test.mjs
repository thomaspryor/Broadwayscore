// BRO-4745 acceptance: the Codex trial tracker card is wired to the live runner.
// The card stays open on purpose (every runner summary is posted to it), so this
// only proves the wiring a closer would otherwise check by hand.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const runner = fs.readFileSync('scripts/codex/daily-runner.js', 'utf8');

test('daily runner posts its summaries through the rotating log-card poster (BRO-9058)', () => {
  assert.doesNotMatch(runner, /const RUNNER_CARD\s*=/);
  assert.match(runner, /scripts\/codex\/post-runner-note\.js/);
  assert.match(runner, /RUN SUMMARY NOT POSTED/);
  // The poster reads a file, so secrets must be redacted before it is written (the old linearBrain() redacted every --comment).
  assert.match(runner, /writeFileSync\(notePath, R\.redactSecrets\(note/);
});

test('the trial has a runner workflow, instructions file and a trust ladder', () => {
  for (const f of ['.github/workflows/codex-runner.yml', 'AGENTS.md', 'scripts/codex-trust-ladder.js', 'scripts/codex/auth-store.js']) {
    assert.ok(fs.existsSync(f), `${f} missing`);
  }
});
