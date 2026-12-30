import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const S = require('../../scripts/lib/opening-date-settlement');

test('late reviews flag trusted listings but protect official and human dates', () => {
  const base = { openingDate: '2026-10-01', category: 'west-end', openingDateSource: 'theatremonkey' };
  const shows = [
    { ...base, id: 'listing' },
    { ...base, id: 'person', humanCorrectedOpeningDate: '2026-10-01' },
    { ...base, id: 'broadway', category: 'broadway', openingDateSource: 'ibdb' },
    { ...base, id: 'recent', openingDate: '2026-10-04' },
    { ...base, id: 'few' },
  ];
  const run = ['2026-10-06', '2026-10-07', '2026-10-07'].map((date, i) => ({ date, outlet: `outlet-${i}` }));
  const evidence = (show) => ({ run: show.id === 'few' ? run.slice(0, 2) : run });
  assert.deepEqual([...S.tooSoonIds(shows, evidence, '2026-12-30')], ['listing']);
});
