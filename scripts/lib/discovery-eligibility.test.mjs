import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { isClosedShowEligibleForBatchDiscovery, REGIONAL_RETRY_WINDOW_DAYS, BROADWAY_RETRY_WINDOW_DAYS } = require('./discovery-eligibility.js');

const NOW = new Date('2026-08-15T12:00:00Z').getTime();

test('open show → always eligible regardless of category', () => {
  assert.equal(isClosedShowEligibleForBatchDiscovery({ status: 'open', category: 'broadway' }, NOW), true);
  assert.equal(isClosedShowEligibleForBatchDiscovery({ status: 'open', category: 'regional' }, NOW), true);
});

test('closed off-broadway and west-end shows → excluded', () => {
  assert.equal(isClosedShowEligibleForBatchDiscovery({ status: 'closed', category: 'off-broadway' }, NOW), false);
  assert.equal(isClosedShowEligibleForBatchDiscovery({ status: 'closed', category: 'west-end', closingDate: '2026-08-01' }, NOW), false);
});

// BRO-6463 (owner decision 2026-11-30): Broadway gets the same bounded post-close window.
test('closed broadway show inside the window → eligible; past it → excluded; undated → excluded', () => {
  const ago = (d) => new Date(NOW - d * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  assert.equal(isClosedShowEligibleForBatchDiscovery({ status: 'closed', category: 'broadway', closingDate: ago(BROADWAY_RETRY_WINDOW_DAYS - 1) }, NOW), true);
  assert.equal(isClosedShowEligibleForBatchDiscovery({ status: 'closed', category: 'broadway', closingDate: ago(BROADWAY_RETRY_WINDOW_DAYS + 1) }, NOW), false);
  assert.equal(isClosedShowEligibleForBatchDiscovery({ status: 'closed', category: 'broadway' }, NOW), false, 'cannot date it: no endless retry');
  assert.equal(isClosedShowEligibleForBatchDiscovery({ status: 'closed', category: 'broadway', closingDate: 'not-a-date' }, NOW), false);
});

test('closed regional show within retry window → eligible', () => {
  const closingDate = new Date(NOW - 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  assert.equal(isClosedShowEligibleForBatchDiscovery({ status: 'closed', category: 'regional', closingDate }, NOW), true);
});

test('closed regional show past retry window → excluded (ages out like everyone else)', () => {
  const closingDate = new Date(NOW - (REGIONAL_RETRY_WINDOW_DAYS + 10) * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  assert.equal(isClosedShowEligibleForBatchDiscovery({ status: 'closed', category: 'regional', closingDate }, NOW), false);
});

test('closed regional show just inside the window → still eligible', () => {
  const closingDate = new Date(NOW - (REGIONAL_RETRY_WINDOW_DAYS - 1) * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  assert.equal(isClosedShowEligibleForBatchDiscovery({ status: 'closed', category: 'regional', closingDate }, NOW), true);
});

test('closed regional show with no closingDate on record → eligible (unknown treated as recent)', () => {
  assert.equal(isClosedShowEligibleForBatchDiscovery({ status: 'closed', category: 'regional', closingDate: null }, NOW), true);
});

test('closed regional show with unparseable closingDate → eligible (fails safe)', () => {
  assert.equal(isClosedShowEligibleForBatchDiscovery({ status: 'closed', category: 'regional', closingDate: 'not-a-date' }, NOW), true);
});

test('missing show → treated as eligible (fail open, matches prior behavior for malformed input)', () => {
  assert.equal(isClosedShowEligibleForBatchDiscovery(null, NOW), true);
});

// BRO-7213: budget-capped batch scrapers defer the oldest shows, not new openings.
test('newestOpeningFirst: newest opening first, ties stable, undated last, input untouched', () => {
  const { newestOpeningFirst } = require('./discovery-eligibility.js');
  const input = [
    { id: 'a', openingDate: '2023-03-01' },
    { id: 'none' },
    { id: 'b', openingDate: '2026-10-01' },
    { id: 'c', openingDate: '2025-01-01' },
    { id: 'd', openingDate: '2026-10-01' },
  ];
  assert.deepEqual(newestOpeningFirst(input).map((s) => s.id), ['b', 'd', 'c', 'a', 'none']);
  assert.equal(input[0].id, 'a');
  assert.deepEqual(newestOpeningFirst(null), []);
});
