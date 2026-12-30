// BRO-10203: a duplicate dispatch of one plan queued behind the first, checked out the
// dispatch-time commit, re-ran the applied plan and overwrote "applied" with "partial".
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

for (const wf of ['execute-approved-fix.yml', 'auto-fix-feedback-bug.yml']) {
  test(`${wf} checks out main's tip, so a queued run sees the plan the previous run wrote`, () => {
    const yml = fs.readFileSync(new URL(`../../.github/workflows/${wf}`, import.meta.url), 'utf8');
    const step = yml.split(/\n\s*- name: /).find((s) => s.startsWith('Checkout repository'));
    assert.ok(step, 'Checkout repository step not found');
    assert.match(step, /^\s+ref: main$/m);
  });
}
