/**
 * BRO-9589: add-show refuses a "revival" tag next to isRevival:false (validate-data errors on
 * that pair after landing; this catches it at plan time).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { applyAddShow } = require('../../scripts/lib/add-show-action.js');

// Inline fixture (no live data): a minimal valid off-broadway add-show row.
const base = {
  id: 'fixture-play-off-broadway-2026', title: 'Fixture Play', slug: 'fixture-play-off-broadway-2026',
  venue: 'Fixture Theatre', openingDate: '2026-10-15', closingDate: '2026-11-01', status: 'closed',
  type: 'play', category: 'off-broadway', market: 'broadway', synopsis: 'A fixture synopsis.',
  openingDateSource: 'two-source:tdf+producer', creativeTeam: [{ name: 'A Writer', role: 'Playwright' }],
  cast: [], ticketLinks: [], theaterAddress: '1 Fixture Street, New York, NY 10001',
  evidenceUrls: ['https://example.com/a', 'https://example.com/b'], previewsStartDate: '2026-10-11',
};
const OPTS = { isRetired: () => false };
const withFlags = (tags, isRevival) => ({ type: 'add-show', show: { ...base, tags, isRevival } });

test('revival tag with isRevival:false is refused', () => {
  const r = applyAddShow([], withFlags(['revival'], false), OPTS);
  assert.equal(r.ok, false);
  assert.match(r.reason, /revival/);
});

test('revival tag with isRevival:true, and no tag with false, are accepted', () => {
  assert.equal(applyAddShow([], withFlags(['revival'], true), OPTS).ok, true);
  assert.equal(applyAddShow([], withFlags([], false), OPTS).ok, true);
});
