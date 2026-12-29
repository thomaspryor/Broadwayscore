// BRO-10254: a week of a UK tour at a London receiving house must not keep its own page beside the tour's.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { findTourStopPages } = require('../../scripts/lib/tour-stop-duplicate.js');
const { applyRetireShow } = require('../../scripts/lib/retire-show-action.js');
const { applyAddShow, newRowDuplicate } = require('../../scripts/lib/add-show-action.js');

const row = (id, title, venue, openingDate, closingDate, extra = {}) => ({
  id, slug: id, title, venue, openingDate, closingDate, status: 'closed', type: 'play', category: 'off-west-end', market: 'west-end', tags: [], ...extra });
const tour = (id, title, venue, openingDate, closingDate) => row(id, title, venue, openingDate, closingDate,
  { category: 'regional', market: 'regional', tags: ['regional', 'uk-tour', 'play'] });

const choirStop = row('the-choir-of-man-off-west-end-2026', 'The Choir of Man', 'New Wimbledon Theatre', '2026-03-14', '2026-03-21');
const choirTour = tour('the-choir-of-man-uk-tour-regional-2026', 'The Choir of Man', 'New Wimbledon Theatre, London (UK and Ireland Tour)', '2026-03-14', '2026-12-05');
const england = [
  row('dear-england-new-wimbledon-theatre-off-west-end-2026', 'Dear England', 'New Wimbledon Theatre', '2026-02-24', '2026-02-28'),
  tour('dear-england-uk-tour-regional-2025', 'Dear England', 'Theatre Royal, Plymouth (UK Tour)', '2025-09-15', '2026-03-14'),
];

test('pairs a tour stop with its tour, whether or not it is the first stop', () => {
  assert.deepEqual(findTourStopPages([choirStop, choirTour, ...england]).map((p) => p.stop), [choirStop.id, england[0].id]);
});

test('leaves real London seasons, other titles and weeks outside the tour alone', () => {
  assert.deepEqual(findTourStopPages([
    choirTour,
    row('the-choir-of-man-marble-arch-off-west-end-2026', 'The Choir of Man', 'The Arts at Marble Arch', '2026-10-16', '2026-11-07'),
    row('the-choir-of-man-new-wimbledon-2024', 'The Choir of Man', 'New Wimbledon Theatre', '2024-03-14', '2024-03-21'),
    tour('the-car-man-uk-tour-regional-2026', 'The Car Man', 'Theatre Royal, Plymouth (UK Tour)', '2026-06-15', '2026-11-21'),
    row('the-car-man-off-west-end-2026', 'The Car Man', "Sadler's Wells", '2026-07-28', '2026-08-29'),
    row('dear-england-stratford-east-2025', 'Dear England', 'Theatre Royal, Stratford East', '2025-11-01', '2025-11-20'),
    england[1],
    row('abigails-party-richmond-theatre-off-west-end-2026', "Abigail's Party", 'Richmond Theatre', '2026-07-20', '2026-07-25'),
  ]), []);
});

test('adding a tour is refused while one of its stops has its own page, unless declared distinct', () => {
  const { slug, ...rest } = choirTour;
  const show = { ...rest, slug, city: 'london-uk' };
  const refused = applyAddShow([choirStop], { show }, { isRetired: () => false, retiredEntries: [] });
  assert.equal(refused.ok, false);
  assert.equal(refused.duplicateOf, choirStop.id, refused.reason);
  const declared = applyAddShow([choirStop], { show, distinctFrom: [choirStop.id] }, { isRetired: () => false, retiredEntries: [] });
  assert.doesNotMatch(declared.reason || '', /tour-stop/);
});

test('a second stop page is still caught when only the first is declared, on the automated path too', () => {
  const richmond = { ...choirStop, id: 'the-choir-of-man-richmond-2026', venue: 'Richmond Theatre', openingDate: '2026-04-06', closingDate: '2026-04-11' };
  assert.equal(newRowDuplicate([choirStop, richmond], choirTour, [choirStop.id], { ticketOnly: true }).other, richmond.id);
  assert.equal(newRowDuplicate([choirTour], choirStop, [], { ticketOnly: true }).other, choirTour.id);
  assert.deepEqual(findTourStopPages([{ ...choirStop, distinctFrom: [choirTour.id] }, choirTour]), []);
});

test('the stop page can be retired into the tour page once it holds no reviews', () => {
  const action = (r, t) => ({ type: 'retire-show', id: r.id, expectTitle: r.title, duplicateOf: t.id, reason: 'BRO-10254 test' });
  const retired = [];
  const deps = (n) => ({ reviewCount: () => n, retire: (...a) => { retired.push(a); return { ok: true }; } });
  assert.match(applyRetireShow([choirStop, choirTour], action(choirStop, choirTour), deps(2)).reason, /2 review/);
  assert.equal(applyRetireShow([...england], action(england[0], england[1]), deps(0)).reason, undefined);
  assert.equal(retired.length, 1);
  const season = { ...england[0], venue: 'Theatre Royal, Stratford East' };
  assert.match(applyRetireShow([season, england[1]], action(season, england[1]), deps(0)).reason, /not the same house/);
});
