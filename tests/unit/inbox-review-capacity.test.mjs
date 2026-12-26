import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const R = createRequire(import.meta.url)('../../scripts/lib/inbox-review.js');

test('verification sees the report context for actual, hypothetical and resolved capacity concerns', () => {
  for (const body of [
    'Expo reports 12 of 15 builds used and a build has waited 3 hours.',
    'Decision: should we upgrade? Builds can wait in line for a long time and a heavy month could hit the 15 build limit and stall a release.',
    'Expo queue cleared; all builds completed and capacity is restored.',
  ]) {
    const prompt = R.buildVerifyPrompt({ issue: 'Expo capacity', quote: 'builds', email: { body } });
    assert.ok(prompt.includes(body), 'verification must see the original report, not only the candidate quote');
    assert.match(prompt, /hypothetical/i);
    assert.match(prompt, /already (?:fixed|resolved)/i);
  }
});
