// BRO-7275 class guard: westendtheatre.com show pages give the run as a range
// field ("Performance dates 11 January 2027 - 18 January 2027") with no
// "booking until" wording. The extractor read that as no_date_found, and the WE
// closing audit carded a show running to its stored close as POSSIBLY-CLOSED
// (BRO-8818, black-is-the-color-of-my-voice-west-end-2026). Requires the real
// extractor (CLAUDE.md rule 15).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { extractWestEndClosingDateDetailed: x } = require('../../scripts/lib/we-closing-date-extract.js');

const NOW = new Date('2026-12-05T00:00:00Z');
const page = body => `<h1>Black Is The Color Of My Voice</h1><div>${body}</div>`;

test('WET range field: end date is the closing date (BRO-8818 page shape)', () => {
  const r = x(page('Venue Garrick Theatre , London Performance dates 11 January 2027 - 18 January 2027 Running time 1 hour 15 minutes'), 'Black Is the Color of My Voice', NOW);
  assert.equal(r.date, '2027-01-18');
  assert.match(r.quote, /18 January 2027$/);
});

test('WET range field: en dash, start without a year, "to" separator', () => {
  const t = 'Black Is the Color of My Voice';
  assert.equal(x(page('Performance dates 11 January 2027 – 18 January 2027'), t, NOW).date, '2027-01-18');
  assert.equal(x(page('Performance dates 11 January - 18 January 2027'), t, NOW).date, '2027-01-18');
  assert.equal(x(page('Performance dates: Mon 11 Jan 2027 to Mon 25 Jan 2027'), t, NOW).date, '2027-01-25');
});

test('existing anchors still read the date after the anchor', () => {
  const t = 'Black Is the Color of My Voice';
  assert.equal(x(page('Booking until 12 July 2027 at the Garrick.'), t, NOW).date, '2027-07-12');
  const r = x(page('Final performance on 3 March 2027.'), t, NOW);
  assert.equal(r.date, '2027-03-03');
  assert.match(r.quote, /3 March 2027$/);
});

test('a page with no run wording still reports no_date_found', () => {
  assert.deepEqual(x(page('Running time 1 hour 15 minutes'), 'Black Is the Color of My Voice', NOW), { date: null, kind: 'no_date_found' });
});
