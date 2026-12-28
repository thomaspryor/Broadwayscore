// BRO-10085: the scorer takes the newest shows first, so reviews of older shows waited for months behind a queue that
// never emptied. A quarter of every run goes to the longest waits.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const { takeWithLongestWaiting, waitingSinceMs } = createRequire(import.meta.url)('../../scripts/lib/scoring-lane.js');

const now = Date.parse('2026-12-27');
const day = (n) => now - n * 864e5;
const opts = { waitingSince: (f) => f.seen, isUrgent: (f) => !!f.urgent, now };
const fresh = (n) => Array.from({ length: n }, (_, i) => ({ id: `new${i}`, seen: day(1) }));

test('a long wait at the back of a full queue gets a slot, longest first, and the run stays the same size', () => {
  const queue = [...fresh(12), { id: 'm', seen: day(40) }, { id: 'old', seen: day(90) }, { id: 'undated', seen: NaN }, { id: 'recent', seen: day(2) }];
  const ids = takeWithLongestWaiting(queue, 8, opts).map((f) => f.id);
  assert.equal(ids.length, 8);
  assert.deepEqual(ids.slice(-2), ['undated', 'old']);
  assert.equal(new Set(ids).size, 8);
});

test('newest first is unchanged when nobody has waited long, when the queue fits, or without a limit', () => {
  assert.deepEqual(takeWithLongestWaiting(fresh(12), 8, opts).map((f) => f.id), fresh(8).map((f) => f.id));
  assert.equal(takeWithLongestWaiting(fresh(5), 8, opts).length, 5);
  assert.equal(takeWithLongestWaiting(fresh(5), undefined, opts).length, 5);
});

test('an opening-night review never gives up its slot', () => {
  const queue = [...fresh(8).map((f) => ({ ...f, urgent: true })), { id: 'old', seen: day(90) }];
  assert.ok(takeWithLongestWaiting(queue, 8, opts).every((f) => f.urgent));
});

test('the scorer uses it', () => {
  assert.match(fs.readFileSync(new URL('../../scripts/llm-scoring/index.ts', import.meta.url), 'utf8'), /takeWithLongestWaiting\(shardedFiles, options\.limit[\s\S]{0,80}waitingSinceMs\(f\.data\)/);
});

test('a re-homed import with no firstSeenAt waits from the day it moved, so it cannot take the oldest-first slots', () => {
  const moved = Array.from({ length: 20 }, () => ({ addedAt: '2026-04-05T16:24:54Z', reroutedAt: '2026-12-26T10:30:15Z' }));
  const old = { firstSeenAt: '2026-10-11T06:50:14Z', textFetchedAt: '2026-11-25T18:14:06Z' };
  const ids = takeWithLongestWaiting([...moved, old], 8, { waitingSince: waitingSinceMs, now });
  assert.ok(ids.includes(old));
  assert.equal(waitingSinceMs({ addedAt: '2026-04-05T16:24:54Z' }), Date.parse('2026-04-05T16:24:54Z'));
});
