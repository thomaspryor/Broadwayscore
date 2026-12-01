// BRO-8583 class guard: opening-night-express.yml must not swallow
// express-retry-queue.js failures (continue-on-error / || true / || echo).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
const require = createRequire(import.meta.url);
const { findSwallowedAuditWriters } = require('./swallowed-audit-writer-check.js');
const p = '.github/workflows/opening-night-express.yml';
const text = fs.readFileSync(p, 'utf8');

test('opening-night-express.yml has no swallowed audit writers', () => {
  const r = findSwallowedAuditWriters(text, (s) => /express-retry-queue/.test(s));
  assert.deepEqual(r, []);
});
test('retry-queue step propagates the script exit code', () => {
  const i = text.indexOf('Queue same-night retry after failed run');
  const step = text.slice(i, text.indexOf('- name: Commit stage-latency', i));
  assert.doesNotMatch(step, /continue-on-error/);
  assert.doesNotMatch(step, /evaluate[\s\S]*?\|\| echo/);
  assert.match(step, /exit "\$rc"/);
});
