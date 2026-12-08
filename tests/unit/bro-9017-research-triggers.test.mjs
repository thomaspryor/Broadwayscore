import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { filterFirstPreviewShows, filterMonthAfterOpeningShows } = require('../../scripts/lib/commercial-queue.js');
const b = (o) => ({ slug: o.id, category: 'broadway', status: 'open', ...o });
test('first preview: today only, Broadway only, skips a sourced capitalization', () => {
  const shows = [b({ id: 'a', previewsStartDate: '2026-12-08' }), b({ id: 'b', previewsStartDate: '2026-12-09' }), b({ id: 'c', previewsStartDate: '2026-12-08', category: 'off-broadway' }), b({ id: 'd', previewsStartDate: '2026-12-08' })];
  const commercial = { shows: { d: { capitalization: 5, capitalizationSource: 'SEC' } } };
  assert.deepEqual(filterFirstPreviewShows(shows, commercial, '2026-12-08'), ['a']);
});
test('month after opening: 30-32 days, skips recently researched and closed', () => {
  const shows = [b({ id: 'a', openingDate: '2026-11-08' }), b({ id: 'b', openingDate: '2026-11-20' }), b({ id: 'c', openingDate: '2026-11-07' }), b({ id: 'd', openingDate: '2026-11-08', status: 'closed' })];
  const commercial = { shows: { c: { lastResearchedAt: '2026-12-01T00:00:00Z' } } };
  assert.deepEqual(filterMonthAfterOpeningShows(shows, commercial, '2026-12-08'), ['a']);
});
test('first preview: a 3-day catch-up window, and no re-queue once researched since previews began', () => {
  const shows = [b({ id: 'a', previewsStartDate: '2026-12-06' }), b({ id: 'b', previewsStartDate: '2026-12-04' }), b({ id: 'c', previewsStartDate: '2026-12-06' })];
  const commercial = { shows: { c: { lastResearchedAt: '2026-12-07T10:00:00Z' } } };
  assert.deepEqual(filterFirstPreviewShows(shows, commercial, '2026-12-08'), ['a']);
});
