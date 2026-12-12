import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { resolveOutletFromUrl } = require('../../scripts/lib/review-normalization.js');
const { planGapIngests } = require('../../scripts/lib/coverage-adversarial-probe.js');

test('the Melbourne review is recognized and eligible for gap ingestion', () => {
  const url = 'https://seniorsinmelbourne.com.au/mrs-doubtfire-the-musical';
  assert.equal(resolveOutletFromUrl(url)?.outletId, 'seniors-in-melbourne');
  const rows = [{ showId: 'mrs-doubtfire-regional-2026', sampleState: 'measured', candidates: [{ url, state: 'gap' }] }];
  assert.deepEqual(planGapIngests(rows, { outletOf: resolveOutletFromUrl }), [
    { showId: 'mrs-doubtfire-regional-2026', urls: [url], unresolved: [] },
  ]);
});
