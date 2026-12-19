import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { parseSeatplanPage, seatplanPageMatches, sameVenue, orderCandidates, dueThisWeek, WEEKLY_SLICES } = require('./seatplan-page.js');

const ld = obj => `<script type="application/ld+json">${JSON.stringify(obj)}</script>`;
const event = (venue, endDate) => ld({ '@type': 'TheaterEvent', name: 'X', location: { '@type': 'PerformingArtsTheater', name: venue }, endDate });
const page = (...blocks) => `<html><head>${blocks.join('')}</head><body></body></html>`;
const row = venue => ({ id: 'r', title: 'X', venue });
const TODAY = '2026-12-02';

// Shapes taken from real seatplan.com pages, 2026-12-02 (BRO-8684).
test('same venue, future dates: match', () => {
  const html = page(ld({ '@type': 'BreadcrumbList' }), event('Hampstead Theatre', '2026-12-03T22:00:00+00:00'), event('Hampstead Theatre', '2026-12-10T22:00:00+00:00'));
  assert.equal(seatplanPageMatches(html, row('Hampstead Theatre'), TODAY).reason, 'match');
  // Naming differences between SeatPlan and us still nest.
  assert.equal(seatplanPageMatches(page(event('National Theatre - Olivier', '2027-01-10')), row('National Theatre (Olivier)'), TODAY).ok, true);
  assert.equal(seatplanPageMatches(page(event('Old Vic Theatre', '2027-01-10')), row('The Old Vic'), TODAY).ok, true);
  assert.equal(seatplanPageMatches(page(event('The Other Palace', '2027-01-10')), row('The Other Palace - Main Theatre'), TODAY).ok, true);
});

test('another production of the same title is refused (venue guard)', () => {
  // seatplan.com/london/peter-pan-tickets/ is the National Theatre's; ours is at Polka.
  assert.equal(seatplanPageMatches(page(event('National Theatre - Olivier', '2027-01-10')), row('Polka Theatre'), TODAY).reason, 'wrong-venue');
  assert.equal(seatplanPageMatches(page(event('Phoenix Theatre', '2027-01-10')), row("King's Head Theatre"), TODAY).reason, 'wrong-venue');
  assert.equal(seatplanPageMatches(page(event('National Theatre - Lyttelton', '2027-01-10')), row('Globe Theatre'), TODAY).reason, 'wrong-venue');
});

test('a past run at the right venue is refused', () => {
  // robin-hood-tickets is the Palladium's 2024 panto, last show 2025-01-12.
  const v = seatplanPageMatches(page(event('London Palladium', '2025-01-12')), row('London Palladium'), TODAY);
  assert.equal(v.reason, 'ended');
  assert.equal(v.daysPastEnd, 689);
});

test('dates are judged per event at our venue (review findings, BRO-8684)', () => {
  // An open-ended run has no endDate: a past startDate must not read as ended.
  const open = ld({ '@type': 'TheaterEvent', location: { name: 'Apollo Victoria Theatre' }, startDate: '2016-06-07' });
  assert.equal(seatplanPageMatches(page(open), row('Apollo Victoria Theatre'), TODAY).reason, 'match');
  // An old run at our venue plus a current run elsewhere is not our production.
  const mixed = page(event('Polka Theatre', '2024-01-05'), event('National Theatre - Olivier', '2027-01-10'));
  assert.equal(seatplanPageMatches(mixed, row('Polka Theatre'), TODAY).reason, 'ended');
});

test('a comma or a place name never widens a venue match', () => {
  // Cutting "Theatre Royal, Haymarket" at the comma used to leave a bare "Theatre Royal".
  assert.equal(seatplanPageMatches(page(event('Theatre Royal Drury Lane', '2027-01-10')), row('Theatre Royal, Haymarket'), TODAY).reason, 'wrong-venue');
  assert.equal(seatplanPageMatches(page(event('Apollo Theatre', '2027-01-10')), row('Apollo Theatre, Shaftesbury Avenue'), TODAY).ok, true);
  assert.equal(seatplanPageMatches(page(event('Theatre Royal Haymarket', '2027-01-10')), row('Haymarket, Theatre Royal'), TODAY).ok, true);
  // Lyric Theatre (Shaftesbury Avenue) is not the Lyric Hammersmith.
  assert.equal(sameVenue('Lyric Theatre', 'Lyric Hammersmith'), false);
  assert.equal(sameVenue('Lyric Hammersmith Theatre', 'Lyric Hammersmith'), true);
});

test('news or FAQ page with no event is refused', () => {
  const html = page(ld({ '@type': 'FAQPage' }), ld({ '@type': 'BreadcrumbList' }));
  assert.equal(seatplanPageMatches(html, row('Jermyn Street Theatre'), TODAY).reason, 'no-event');
  assert.equal(seatplanPageMatches('', row('Jermyn Street Theatre'), TODAY).reason, 'no-event');
});

test('missing venue on either side is refused', () => {
  assert.equal(seatplanPageMatches(page(event('Hampstead Theatre', '2027-01-10')), row(''), TODAY).reason, 'no-venue');
  assert.equal(seatplanPageMatches(page(ld({ '@type': 'TheaterEvent', endDate: '2027-01-10' })), row('Hampstead Theatre'), TODAY).reason, 'no-venue');
});

test('malformed JSON-LD, @graph and array forms are handled', () => {
  const html = page('<script type="application/ld+json">{not json</script>',
    ld({ '@graph': [{ '@type': 'TheaterEvent', location: { name: 'Garrick Theatre' }, endDate: '2027-02-01' }] }),
    ld([{ '@type': ['TheaterEvent'], location: 'Garrick Theatre', startDate: '2027-03-01' }]));
  const p = parseSeatplanPage(html);
  assert.deepEqual({ ...p, list: undefined }, { venues: ['Garrick Theatre'], latestEnd: '2027-02-01', events: 2, list: undefined });
  assert.equal(seatplanPageMatches(html, row({ name: 'Garrick Theatre, London' }), TODAY).ok, true);
});

test('renamed venues and all-stopword names still match (live false alarms, BRO-8684)', () => {
  // Rent: SeatPlan uses the 2026 name, we use the old one.
  assert.equal(seatplanPageMatches(page(event('Tom Stoppard Theatre', '2027-01-10')), row("Duke of York's Theatre"), TODAY).ok, true);
  // Cabaret: every word of "Playhouse Theatre" is a stopword, so only equality can match it.
  assert.equal(seatplanPageMatches(page(event('Playhouse Theatre', '2027-01-10')), row('Playhouse Theatre'), TODAY).ok, true);
  // Magic Mike Live: the London Hippodrome is the Hippodrome Casino.
  assert.equal(seatplanPageMatches(page(event('Hippodrome Casino', '2027-01-10')), row('London Hippodrome (Over 18s Only)'), TODAY).ok, true);
  assert.equal(sameVenue('Soho Place', '@sohoplace'), true);
  // Equality never widens to unrelated names.
  assert.equal(sameVenue('Playhouse Theatre', 'Soho Playhouse'), false);
  assert.equal(sameVenue('London Palladium', 'Aldwych Theatre'), false);
});

test('weekly runs reach every show within WEEKLY_SLICES weeks (BRO-8692)', () => {
  // SeatPlan throttles each run after ~60-130 lookups, so a run reaches only
  // part of the list. Weekly runs help only if together they cover all of it,
  // upcoming shows included (with open-first ordering they never got a turn).
  const shows = Array.from({ length: 200 }, (_, i) => ({ id: `show-${i}-west-end-2026`, status: i % 4 ? 'upcoming' : 'open' }));
  const perRun = Math.ceil(shows.length / WEEKLY_SLICES);
  const head = day => orderCandidates(shows, day).slice(0, perRun).map(s => s.id);
  const mondays = Array.from({ length: WEEKLY_SLICES }, (_, i) => new Date(Date.UTC(2026, 11, 7 + 7 * i)).toISOString().slice(0, 10));
  const heads = mondays.map(head);
  assert.equal(new Set(heads.flat()).size, shows.length, 'some show is never near the front');
  for (let i = 1; i < heads.length; i++) assert.notDeepEqual(heads[i], heads[0], `${mondays[i]} repeats ${mondays[0]}`);
  // Same day, same order (a dry run matches the real run that day); any day of a week gives that week's order.
  assert.deepEqual(head('2026-12-07'), heads[0]);
  assert.deepEqual(orderCandidates(shows, '2026-12-07'), orderCandidates(shows, '2026-12-13'));
  assert.notDeepEqual(orderCandidates(shows, '2026-12-06'), orderCandidates(shows, '2026-12-07'), 'weeks start on Monday');
  assert.equal(orderCandidates(shows, '2026-12-07').length, shows.length, 'rotation keeps every show');
  assert.equal(shows[0].id, 'show-0-west-end-2026', 'input not mutated');
  assert.equal(orderCandidates([], '2026-12-07').length, 0);
  assert.equal(orderCandidates(shows, '').length, shows.length, 'bad date still orders');
});

test('existing links are re-checked a sixth a week, all within WEEKLY_SLICES weeks (BRO-8692)', () => {
  // Run 46975887129: re-checking all 58 links used 59 of ~108 requests before
  // SeatPlan throttled, leaving ~30 lookups for a ~37-show weekly slice.
  const linked = Array.from({ length: 58 }, (_, i) => ({ id: `linked-${i}-west-end-2026` }));
  const mondays = Array.from({ length: WEEKLY_SLICES }, (_, i) => new Date(Date.UTC(2026, 11, 7 + 7 * i)).toISOString().slice(0, 10));
  const weekly = mondays.map(d => dueThisWeek(linked, d));
  for (const w of weekly) assert.ok(w.length <= Math.ceil(58 / WEEKLY_SLICES), `re-checks ${w.length} in one week`);
  assert.equal(new Set(weekly.flat().map(s => s.id)).size, linked.length, 'some link is never re-checked');
  assert.deepEqual(dueThisWeek([], '2026-12-07'), []);
});
