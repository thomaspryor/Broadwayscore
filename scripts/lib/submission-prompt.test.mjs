import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const { buildValidationPrompt } = require('./submission-prompt.js');

test('shared prompt includes deterministic matches and declared runs', () => {
  const show = { id: 'example', title: 'Example', tourLegs: [{ startDate: '2026-01-01', endDate: '2026-01-10', venue: 'Tour' }] };
  const prompt = buildValidationPrompt({ submissionData: { reviewUrl: 'https://example.org', showName: 'Example', criticName: 'A Critic' }, shows: [show], candidates: [show], matchedOutlet: { id: 'outlet', displayName: 'Outlet' }, matchedCritic: { knownOutlets: ['outlet'], totalReviews: 4 }, today: '2026-12-01' });
  for (const phrase of ['DETERMINISTIC TITLE MATCH', 'DETERMINISTIC OUTLET DOMAIN MATCH', 'DETERMINISTIC CRITIC MATCH', 'tour leg 2026-01-01 to 2026-01-10: Tour', 'including a tour leg or earlier run']) assert.ok(prompt.includes(phrase), phrase);
});

test('both entry points use the shared prompt and local validation applies the declared-run decision', () => {
  for (const name of ['validate-review-submission.js', 'test-review-submission.js']) {
    const source = readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');
    assert.match(source, /buildValidationPrompt\(\{/);
    assert.doesNotMatch(source, /You are validating a theater review submission/);
    assert.match(source, /approveDeclaredRunReview\(/);
  }
});
