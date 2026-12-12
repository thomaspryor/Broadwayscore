import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const document = readFileSync(new URL('../../docs/designs/predict-critic-score-signed-in.md', import.meta.url), 'utf8');

for (const required of [
  'https://claude.ai/artifact/WEBqQaqvfJRqBvpEHKsnag',
  'Signed out',
  'Signed in',
  'After reviews are published',
  'Critic Scorecard',
  'Awaiting Reviews',
  'My Shows',
  'Stats',
  'ScoreBadge',
  'globals.css',
  '.card',
]) {
  test(`design document includes ${required}`, () => {
    assert.ok(document.includes(required), `Missing ${required} in the design document`);
  });
}
