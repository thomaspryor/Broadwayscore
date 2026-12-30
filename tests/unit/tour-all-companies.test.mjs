// BRO-10189: one page for several companies on the road at once (Hamilton 2017-2024).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { tourStops, finishSchedules } = require('../../scripts/fetch-tour-schedules.js');
const { validateOverrides, withAddedStops, isAllCompanies, companyRuleChanged } = require('../../scripts/lib/tour-stop-overrides.js');
const { parseDateRange } = require('../../scripts/lib/tour-schedule.js');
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

test('a city run with its own page is not also a stop of the tour (Hamilton, Chicago 2023)', () => {
  const page = tr('Chicago, IL', 'Nederlander Theatre', 'September 13, 2023\u2013January 28, 2024') + tr('Boston, MA', 'Opera House', 'September 18\u2013November 18, 2018');
  const own = { id: 'hamilton-regional-2023', title: 'Hamilton', category: 'regional', venue: 'James M. Nederlander Theatre, Chicago, IL', openingDate: '2023-09-14', closingDate: '2024-01-28' };
  const cities = shows => tourStops(tour, `<table>${page}</table>`, new Date('2026-12-29'), { allCompanies: true, shows }).map(s => s.city);
  assert.deepEqual(cities([own]), ['Boston, MA']);
  assert.ok(cities([{ ...own, openingDate: '2016-10-19', closingDate: '2020-01-05' }]).includes('Chicago, IL'), 'another year there is not that run');
});

test('a saved closed tour is read again when the company rule changes, and takes a stop added later', () => {
  const doc = { overrides: [], allCompaniesTours: [{ tourId: tour.id, reason: 'r' }] };
  const stops = [{ city: 'Boston, MA', venue: 'B', start: '2018-09-18', end: '2018-11-18' }];
  assert.equal(companyRuleChanged(doc, tour, { stops }), true);
  assert.equal(companyRuleChanged(doc, tour, { stops, allCompanies: true }), false);
  assert.equal(companyRuleChanged({ overrides: [] }, tour, { stops }), false);
  const saved = { [tour.id]: { allCompanies: true, stops } };
  finishSchedules(saved, [tour], [], { addStops: [{ tourId: tour.id, city: 'Reno, NV', venue: 'V', start: '2019-01-02', end: '2019-01-20' }] });
  assert.deepEqual(saved[tour.id].stops.map(s => s.city), ['Boston, MA', 'Reno, NV']);
});

test('day-first and numbered-half dates are read, not dropped', () => {
  const d = c => { const r = parseDateRange(c); return r && [r.start, r.end].map(x => x.toISOString().slice(0, 10)).join(); };
  assert.equal(d('10-15 September 2019'), '2019-09-10,2019-09-15');
  assert.equal(d('4-11 March 2020 *'), '2020-03-04,2020-03-11');
  assert.equal(d('28 January-8 February 2020'), '2020-01-28,2020-02-08');
  assert.equal(d('31 December 2019\u201312 January 2020'), '2019-12-31,2020-01-12');
  assert.equal(d('(1) December 28, 2021\u2013January 11, 2022 # (2) February 1-13, 2022'), '2021-12-28,2022-02-13');
  assert.equal(d('(1) December 28, 2021 (2) dates to come'), null);
  assert.equal(d('31 September 2019'), null);
  for (const c of ['April 23–May 5,2019', 'April 23–May 5. 2019', 'April 23–May 5 2019']) assert.equal(d(c), '2019-04-23,2019-05-05');
});

test('an open tour keeps a second company\'s stops apart, for diary matching only', () => {
  const rows = [tr('Boston, MA', 'Boston Opera House', 'September 18\u2013October 14, 2018'), tr('Charlotte, NC', 'Belk Theater', 'October 10\u2013November 4, 2018'), tr('Tampa, FL', 'Straz Center', 'October 16-28, 2018')];
  const open = { ...tour, closingDate: null, status: 'open' };
  let other = [];
  const stops = tourStops(open, `<table>${rows.join('')}</table>`, new Date('2018-10-20'), { onOtherCompany: r => { other = r; } });
  assert.deepEqual(stops.map(s => s.city), ['Boston, MA', 'Tampa, FL']);
  assert.deepEqual(other.map(s => s.city), ['Charlotte, NC']);
  // A new company years later, and a run with its own page, are neither.
  const read = (extra, shows) => { let got = []; tourStops(open, `<table>${rows.join('')}${extra}</table>`, new Date('2026-12-29'), { shows, onOtherCompany: r => { got = r; } }); return got.map(s => s.city); };
  assert.deepEqual(read(tr('Reno, NV', 'Pioneer Center', 'March 1-6, 2022')), ['Charlotte, NC']);
  assert.deepEqual(read('', [{ category: 'regional', title: 'Hamilton', venue: 'Belk Theater, Charlotte, NC', openingDate: '2018-10-10', closingDate: '2018-11-04' }]), []);
  const { buildPageMap } = require('../../scripts/lib/diary-page-map.js');
  const visit = tours => buildPageMap({ shows: [{ ...open, venue: 'North American Tour' }], tours: { [open.id]: tours } })
    .pageForVisit({ id: 'x', title: 'Hamilton', venue: 'Belk Theater', city: 'Charlotte', category: 'us-regional', openingDate: null }, '2018-10-20');
  assert.deepEqual(visit({ stops, otherCompany: other }), { id: open.id, reason: 'tour-out-that-day' });
  assert.equal(visit({ stops }), null);
});
