import test from 'node:test';
import assert from 'node:assert/strict';
import 'tsx/cjs';
import { createRequire } from 'node:module';
const { cityLists } = createRequire(import.meta.url)('../../scripts/lib/onboarding-tour-lists.ts');

const stop = (city, start, end) => ({ city, start, end });
const tours = [
  { id: 'future', title: 'Future', status: 'upcoming', score: null, stops: [stop('Chicago', '2027-08-01', '2027-08-15')] },
  { id: 'started', title: 'Started', status: 'open', score: null, stops: [stop('Chicago', '2027-09-01', '2027-09-15'), stop('Boston', '2026-12-01', '2026-12-15')] },
  { id: 'today', title: 'Today', status: 'open', score: null, stops: [stop('Boston', '2027-01-02', '2027-01-10')] },
];
const input = { tours, today: '2027-01-02', windowStart: '2017-01-02', art: () => ({ poster: '/p', showId: 'art', days: 1 }), badPoster: () => false };

test('booked tours include the first national stop, including future tours', () => {
  const { want } = cityLists({ ...input, cityName: 'Chicago' });
  assert.equal(want.find(row => row.showId === 'future').tourStart, '2027-08-01');
  assert.equal(want.find(row => row.showId === 'started').tourStart, '2026-12-01');
});

test('road top-ups have started and expose their first stop date', () => {
  const { want } = cityLists({ ...input, cityName: 'Denver' });
  assert.deepEqual(want.map(row => row.showId).sort(), ['started', 'today']);
  assert.equal(want.find(row => row.showId === 'today').tourStart, input.today);
});
