// BRO-9524: listed London shows near opening that shows.json lacks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { findNearOpeningGaps } = require('./london-near-opening-gaps.js');

const today = '2026-11-10';
const shows = [
  { title: 'Julius Caesar', category: 'off-west-end' },
  { title: 'Pride', category: 'off-west-end' },
  { title: "Sophie's Surprise Christmas Party", category: 'broadway' }, // other market: must not count
];

test("names Sophie's Surprise Christmas Party 3 days before its first preview", () => {
  const gaps = findNearOpeningGaps({ todayIso: today, shows, rows: [
    { title: "Sophie's Surprise Christmas Party", venue: 'Underbelly Boulevard', previewsStartDate: '2026-11-13T19:30:00+00:00', source: 'olt' },
  ] });
  assert.deepEqual(gaps.map(g => [g.title, g.start, g.sources]), [["Sophie's Surprise Christmas Party", '2026-11-13', ['olt']]]);
});

test('house suffixes, far-off starts, long runners, closed runs, retired and pending rows are not gaps', () => {
  const gaps = findNearOpeningGaps({
    todayIso: today, shows,
    pendingShows: [{ title: 'Queued Play' }],
    retired: [{ id: 'peppa-pigs-big-family-show-west-end-2026', title: "Peppa Pig's Big Family Show!", retiredAt: '2026-11-01T00:00:00Z' }],
    rows: [
      { title: 'Julius Caesar - Globe', previewsStartDate: '2026-11-06' },
      { title: 'Pride - Bridge Theatre', previewsStartDate: '2026-11-12' },
      { title: 'Far Future', previewsStartDate: '2027-03-01' },
      { title: 'The Lion King', previewsStartDate: '1999-09-24' },
      { title: 'Already Closed', previewsStartDate: '2026-11-01', closingDate: '2026-11-05' },
      { title: 'Queued Play', previewsStartDate: '2026-11-20' },
      { title: "Peppa Pig's Big Family Show!", previewsStartDate: '2026-11-20' },
    ],
  });
  assert.deepEqual(gaps, []);
});

test('one gap per show, every source named', () => {
  const gaps = findNearOpeningGaps({ todayIso: today, shows, rows: [
    { title: 'Roleplay', previewsStartDate: '2026-11-02', source: 'todaytix-we' },
    { title: 'Roleplay', previewsStartDate: '2026-11-02', source: 'londontheatre' },
  ] });
  assert.equal(gaps.length, 1);
  assert.deepEqual(gaps[0].sources, ['todaytix-we', 'londontheatre']);
});

test('a revival is a gap: an old closed run, an old "X: Subtitle" row or an old retirement does not hide it', () => {
  const gaps = findNearOpeningGaps({
    todayIso: today,
    shows: [
      { title: 'Cabaret', category: 'west-end', status: 'closed', closingDate: '2024-03-01' },
      { title: 'Hamlet: A New Version', category: 'west-end', status: 'closed', closingDate: '2026-10-30' },
      { title: 'Recently Closed', category: 'west-end', status: 'closed', closingDate: '2026-10-30' },
    ],
    retired: [{ id: 'old-retired-west-end-2023', title: 'Old Retired', retiredAt: '2023-05-01T00:00:00Z' }],
    rows: [
      { title: 'Cabaret', previewsStartDate: '2026-11-20' },
      { title: 'Hamlet', previewsStartDate: '2026-11-21' },
      { title: 'Recently Closed', previewsStartDate: '2026-11-22' },
      { title: 'Old Retired', previewsStartDate: '2026-11-23' },
    ],
  });
  assert.deepEqual(gaps.map(g => g.title), ['Cabaret', 'Hamlet', 'Old Retired']);
});

test('a closed row with no closing date and another market\'s retirement do not hide a London listing', () => {
  const gaps = findNearOpeningGaps({
    todayIso: today,
    shows: [{ title: 'Undated Closed', category: 'west-end', status: 'closed', closingDate: null }],
    retired: [{ id: 'broadway-only-2026', title: 'Broadway Only', retiredAt: '2026-11-01T00:00:00Z' }],
    rows: [
      { title: 'Undated Closed', previewsStartDate: '2026-11-20' },
      { title: 'Broadway Only', previewsStartDate: '2026-11-21' },
    ],
  });
  assert.deepEqual(gaps.map(g => g.title), ['Undated Closed', 'Broadway Only']);
});
