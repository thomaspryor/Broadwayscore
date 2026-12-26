import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
const require = createRequire(import.meta.url);
const { hasSkipCiMarker, neutralizeSkipCiMarkers } = require('./skip-ci-marker.js');

test('runner commit messages neutralize every marker in subject and body', () => {
  for (const message of [
    'fix(BRO-8237): Land push with [skip ci] in the commit message never starts land.yml',
    'feat: [CI SKIP] and [no ci]\n\nskip-checks: true',
    'fix: [skip [no ci]ci] and [skip actions] [actions skip]',
    'fix: ordinary title\n\nordinary body',
  ]) {
    const result = neutralizeSkipCiMarkers(message);
    assert.equal(hasSkipCiMarker(result), false, result);
    if (!hasSkipCiMarker(message)) assert.equal(result, message);
  }
});

test('runner sanitizes the final message for both commit paths', () => {
  const source = readFileSync(new URL('../codex/daily-runner.js', import.meta.url), 'utf8');
  assert.match(source, /neutralizeSkipCiMarkers\(message \|\| `fix\(/);
  assert.match(source, /commitAttempt\(card, 1, `feat\(codex-pr-/);
});
