import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { checkTicketLinks } = require('./check-show-ticket-links.js');

const shows = [
  { id: 'a', ticketLinks: [{ platform: 'TodayTix', url: 'https://www.todaytix.com/x' }, { platform: 'SeatPlan', url: 'https://seatplan.com/london/a-tickets/' }] },
  { id: 'b', ticketLinks: [] },
  { id: 'c' },
];

test('present: passes only for shows with a link on that platform', () => {
  const r = checkTicketLinks(shows, ['a', 'b', 'c'], 'todaytix', false);
  assert.deepEqual(r.map(x => x.ok), [true, false, false]);
});

test('absent: passes only for shows without that platform', () => {
  const r = checkTicketLinks(shows, ['a', 'b', 'c'], 'SeatPlan', true);
  assert.deepEqual(r.map(x => x.ok), [false, true, true]);
});

test('an unknown id fails and is marked, never passes as absent', () => {
  const [r] = checkTicketLinks(shows, ['zzz'], 'SeatPlan', true);
  assert.equal(r.ok, false);
  assert.equal(r.unknown, true);
});
