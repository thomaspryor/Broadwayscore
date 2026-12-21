// BRO-8381: "<show>: N review(s) need a decision" was filed 3x in 30 days (BRO-7955/8250/8355)
// because the audit queued each review dispute for a person. BRO-9070 moved them to the
// model-vote settler; this guard fails if the audit queues a per-review "need a decision" row again.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

test('audit-coverage-holes never queues a review dispute for a person', () => {
  const src = fs.readFileSync(new URL('../../scripts/audit-coverage-holes.js', import.meta.url), 'utf8');
  const emitted = src.split('\n').filter((l) => /title:\s*`/.test(l));
  assert.ok(emitted.some((l) => l.includes('automatic settler cannot settle')), 'settler-stuck row must exist');
  for (const l of emitted) assert.ok(!/need a decision/i.test(l), `person-queue title returned: ${l.trim()}`);
});
