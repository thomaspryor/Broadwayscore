import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const ap = require('./app-parity.js');
const { evaluateVerifiability } = require('./verify-gate.js');

const group = { key: 'BRO-9475', files: ['src/components/ScoreBadge.tsx'], commits: [{ sha: 'abcdef1234567', subject: 'Show score panels' }] };

test('a filed parity card carries a safe-form VERIFY the pickers can run', () => {
  const notes = ap.cardNotes(group);
  const v = evaluateVerifiability(notes);
  assert.equal(v.cmd, 'node scripts/check-app-parity-resolved.js --key=BRO9475');
});

test('appCommitsResolve needs the exact marker in an app commit message', () => {
  assert.equal(ap.appCommitsResolve(['Port score panels\n\nAPP-PARITY-WEB BRO9475'], 'BRO-9475'), true);
  assert.equal(ap.appCommitsResolve(['APP-PARITY-WEB BRO94751'], 'BRO-9475'), false);
  assert.equal(ap.appCommitsResolve([], 'BRO-9475'), false);
});

test('card notes tell the worker to put the marker in the app commit', () => {
  assert.match(ap.cardNotes(group), /APP-PARITY-WEB BRO9475/);
});

test('a hyphenated marker in an app commit still resolves the card', () => {
  assert.equal(ap.appCommitsResolve(['APP-PARITY-WEB BRO-9475'], 'BRO-9475'), true);
  assert.equal(ap.appCommitsResolve(['APP-PARITY-WEB BRO-94751'], 'BRO-9475'), false);
});
