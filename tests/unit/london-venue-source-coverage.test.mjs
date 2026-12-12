// LIVE-DATA-LANE: Checks current and upcoming shows for missing venue sources.
import '../../scripts/lib/skip-file-unless-core-data.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { londonSources } = require('../../scripts/lib/london-venue-validation');
const { shows } = require('../../data/shows.json');

test('each current or upcoming off-West-End venue has its own source', () => {
  const active = shows.filter(s => s.category === 'off-west-end'
    && ['open', 'previews', 'upcoming', 'announced'].includes(s.status));
  assert.ok(active.length > 0, 'expected current off-West-End shows');
  const missing = [...new Set(active.filter(s => londonSources(s).length <= 2)
    .map(s => s.venue || '(missing venue)'))].sort();
  assert.deepEqual(missing, [], `Missing venue sources: ${missing.join(', ')}`);
});
