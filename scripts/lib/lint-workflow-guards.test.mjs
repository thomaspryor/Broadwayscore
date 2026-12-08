// BRO-8583 class guard: opening-night-express.yml must not swallow
// express-retry-queue.js failures (continue-on-error / || true / || echo / || :).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const { findSwallowedAuditWriters } = require('./swallowed-audit-writer-check.js');
const here = path.dirname(fileURLToPath(import.meta.url));
const text = fs.readFileSync(path.join(here, '../../.github/workflows/opening-night-express.yml'), 'utf8');

test('opening-night-express.yml has no swallowed audit writers', () => {
  assert.deepEqual(findSwallowedAuditWriters(text, (s) => /express-retry-queue/.test(s)), []);
});
test('retry-queue step propagates the script exit code', () => {
  const i = text.indexOf('- name: Queue same-night retry after failed run');
  assert.ok(i >= 0, 'step not found (renamed?)');
  const e = text.indexOf('- name: Commit stage-latency', i);
  assert.ok(e > i, 'next step anchor not found');
  const step = text.slice(i, e);
  assert.doesNotMatch(step, /continue-on-error/);
  const call = step.slice(step.indexOf('express-retry-queue.js evaluate'));
  const callEnd = call.slice(0, call.indexOf('\n          if '));
  assert.doesNotMatch(callEnd, /\|\|\s*(?:true|echo|:)(?![\w-])/);
  assert.match(step, /exit "\$rc"/);
});
