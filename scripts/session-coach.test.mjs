import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { buildStallNudgeMessage } = require('./lib/stalled-session-sweep.js');

test('coach leaves owner decisions and approvals to the owner', () => {
  const message = buildStallNudgeMessage({ card: 'BRO-7925', idleHours: 24 });
  assert.match(message, /automated coach message/i);
  assert.match(message, /leave owner decisions and approvals to the owner/i);
  assert.match(message, /visual approval/i);
  assert.doesNotMatch(message, /pre-authoriz/i);
});
