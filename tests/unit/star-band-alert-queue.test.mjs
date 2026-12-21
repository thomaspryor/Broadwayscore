import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { unqueuedStarBandFindings } = createRequire(import.meta.url)('../../scripts/lib/star-band-alert-decision.js');

test('only findings not confirmed queued require an alert', () => {
  const queued = { kind: 'unanchored', queued: true };
  const failed = { kind: 'clobbered' };
  const reportOnly = { kind: 'false-truncation' };
  assert.deepEqual(unqueuedStarBandFindings([queued, failed, reportOnly], true), [failed]);
  assert.deepEqual(unqueuedStarBandFindings([queued, reportOnly], true), []);
  assert.deepEqual(unqueuedStarBandFindings([queued, failed, reportOnly], false), [queued, failed]);
});
