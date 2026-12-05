// LIVE-DATA-LANE: reads data/shows.json (untracked core data). Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const { reachesSerpChain } = require('./serp-step-key-guard');

// RULE21: date/provenance checks must not bring census collection into server
// bundles or turn lightweight audits into consumers of paid-search credentials.
for (const name of ['trust-model', 'lane-only-markets', 'lease-guard']) {
  test(`${name} has no transitive collection dependency`, () => {
    assert.equal(reachesSerpChain(require.resolve(`./opening-night-lane/${name}`)), false);
  });
}

test('checking a later-night stamp does not load record grading', () => {
  // A fresh process avoids require.cache from other tests masking the boundary.
  execFileSync(process.execPath, ['-e', `
    const assert = require('node:assert/strict');
    const trust = require(${JSON.stringify(require.resolve('./opening-night-lane/trust-model'))});
    const show = { id: 'later-night-2026', category: 'off-broadway',
      openingDate: '2026-12-03', reviewEmbargoAt: '2026-12-09' };
    const row = trust.buildLaneReview({ showId: show.id, night: '2026-12-09',
      source: 'aggregator', seenAt: '2026-12-10T03:05:00Z', aggregator: {},
      outletId: 'nytimes', criticName: 'Test Critic', url: 'https://example.com/review' });
    assert.equal(trust.isLaneReview(row, show), true);
    assert.equal(trust.isLaneReview(row, { ...show, reviewEmbargoAt: '2026-12-08' }), false);
    assert.equal(require.cache[${JSON.stringify(require.resolve('./press-night-record'))}], undefined);
  `], { stdio: 'pipe' });
});

test('record callers retain the same embargo functions', () => {
  const dates = require('./press-night-embargo');
  const record = require('./press-night-record');
  for (const name of Object.keys(dates).filter(name => name !== 'shiftDay')) {
    assert.equal(record[name], dates[name], name);
  }
});
