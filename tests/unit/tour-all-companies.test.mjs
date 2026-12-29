// BRO-10189: one page for several companies on the road at once (Hamilton 2017-2024).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { tourStops } = require('../../scripts/fetch-tour-schedules.js');
const { validateOverrides, withAddedStops, isAllCompanies } = require('../../scripts/lib/tour-stop-overrides.js');
const { checkTourData } = require('../../scripts/lib/tour-page-audit.js');

const tr = (c, v, d) => `<tr><td>${c}</td><td>${v}</td><td>${d}</td></tr>`;
const html = `<table>${[
  tr('Boston, MA', 'Boston Opera House', 'September 18\u2013November 18, 2018'),
  tr('Charlotte, NC', 'Belk Theater', 'October 10\u2013November 4, 2018'),
  tr('Detroit, MI', 'Fisher Theatre', 'March 12\u2013April 21, 2019'),
  tr('Detroit, MI', 'Aronoff Center', 'March 12\u2013April 21, 2019'),
  tr('Atlanta, GA', 'Fox Theatre', 'August 22\u2013September 26, 2021'),
  tr('Buffalo, NY', "Shea's PAC", 'October 15-27, 2024'),
].join('')}</table>`;
const tour = { id: 'hamilton-tour-2018', title: 'Hamilton', category: 'tour', openingDate: '2018-09-18', closingDate: '2024-07-28', status: 'closed' };

test('every company is kept from launch to close, across the shutdown; the next tour is not', () => {
  const stops = tourStops(tour, html, new Date('2026-12-29'), { allCompanies: true });
  assert.deepEqual(stops.map(s => `${s.city}|${s.venue}`), ['Boston, MA|Boston Opera House', 'Charlotte, NC|Belk Theater', 'Detroit, MI|Fisher Theatre', 'Atlanta, GA|Fox Theatre']);
  // Without the flag: one company's path, up to the shutdown.
  assert.ok(!tourStops(tour, html, new Date('2026-12-29')).some(s => s.city === 'Atlanta, GA'));
  // Never for a tour that is still open: a new company must not join it.
  assert.ok(!tourStops({ ...tour, closingDate: null }, html, new Date('2026-12-29'), { allCompanies: true }).some(s => s.city === 'Charlotte, NC'));
});

test('a stop the source leaves out is added once, in date order', () => {
  const add = [{ tourId: 't', city: 'San Francisco, CA', venue: 'Orpheum Theatre', start: '2019-02-12', end: '2020-03-11', reason: 'r' }];
  const base = [{ city: 'Boston, MA', venue: 'B', start: '2018-09-18', end: '2018-11-18' }, { city: 'Atlanta, GA', venue: 'Fox', start: '2021-08-22', end: '2021-09-26' }];
  assert.deepEqual(withAddedStops('t', base, add).map(s => s.city), ['Boston, MA', 'San Francisco, CA', 'Atlanta, GA']);
  assert.equal(withAddedStops('other', base, add), base);
  const listed = [...base, { city: 'San Francisco, CA', venue: 'Orpheum', start: '2019-02-12', end: '2020-03-11' }];
  assert.equal(withAddedStops('t', listed, add), listed);
});

test('the overrides file refuses a half-filled entry', () => {
  assert.deepEqual(validateOverrides({ overrides: [], allCompaniesTours: [{ tourId: 'a', reason: 'b' }], addStops: [{ tourId: 'a', city: 'Reno, NV', venue: 'v', start: '2019-01-01', end: '2019-01-02', reason: 'r' }] }), []);
  assert.ok(validateOverrides({ overrides: [], allCompaniesTours: [{ tourId: 'a' }] }).length);
  assert.ok(validateOverrides({ overrides: [], addStops: [{ tourId: 'a', city: 'Reno', venue: 'v', start: '2019-01-03', end: '2019-01-02', reason: 'r' }] }).length >= 2);
  assert.equal(isAllCompanies({ allCompaniesTours: [{ tourId: 'a' }] }, 'a'), true);
});

test('overlapping stops are an audit error unless the page is for several companies', () => {
  const stops = [{ city: 'Boston, MA', venue: 'B', start: '2018-09-18', end: '2018-11-18' }, { city: 'Charlotte, NC', venue: 'C', start: '2018-10-10', end: '2018-11-04' }];
  const codes = schedule => checkTourData({ show: tour, parent: null, schedule, today: '2026-12-29' }).map(f => f.code || f.rule || f.type || JSON.stringify(f));
  assert.ok(codes({ stops }).join().includes('stops-overlap'));
  assert.ok(!codes({ stops, allCompanies: true }).join().includes('stops-overlap'));
});
