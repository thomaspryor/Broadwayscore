import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { filterQuarterlyRunningShows } = createRequire(import.meta.url)('../../scripts/lib/commercial-queue.js');
const sh = (slug, extra = {}) => ({ slug, id: slug, title: slug, category: 'broadway', status: 'open', ...extra });
describe('filterQuarterlyRunningShows', () => {
  const today = '2026-12-11';
  const commercial = { shows: {
    fresh: { lastResearchedAt: '2026-11-20T00:00:00Z' },
    stale: { lastResearchedAt: '2026-06-01T00:00:00Z' },
    older: { lastResearchedAt: '2026-03-01T00:00:00Z' },
    done: { lastResearchedAt: '2025-01-01T00:00:00Z', recouped: true },
  } };
  it('picks 90+ day stale and never-researched running shows, oldest first, skipping recouped', () => {
    const shows = [sh('fresh'), sh('stale'), sh('older'), sh('done'), sh('never'), sh('closed', { status: 'closed' }), sh('ob', { category: 'off-broadway' })];
    assert.deepEqual(filterQuarterlyRunningShows(shows, commercial, today), ['never', 'older', 'stale']);
  });
  it('caps the batch', () => {
    const shows = ['a', 'b', 'c'].map((s) => sh(s));
    assert.equal(filterQuarterlyRunningShows(shows, { shows: {} }, today, { cap: 2 }).length, 2);
  });
});
