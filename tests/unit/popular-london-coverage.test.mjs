import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { popularLondonRunsWithoutPage } = createRequire(import.meta.url)('../../scripts/lib/popular-london-coverage.js');

const run = (title, venue, openingDate, extra) => ({ id: 'r', title, venue, openingDate, city: 'London', audienceRatingsCount: 900, ...extra });
const page = (title, venue, previewsStartDate, closingDate, extra) =>
  ({ title, venue, previewsStartDate, closingDate, category: 'west-end', status: 'closed', ...extra });
const missing = (r, pages, opts) => popularLondonRunsWithoutPage([r], pages, opts).length === 1;

const gd = run('Guys & Dolls', 'The Bridge Theatre', '2023-03-14');
const older = page('Guys and Dolls', 'Savoy Theatre', '2015-12-10', '2016-04-10');
const bridge = page('Guys and Dolls', 'Bridge Theatre', '2023-02-27', '2025-01-04', { category: 'off-west-end' });

test('a popular run with only an older run, or a page in another market, is reported (BRO-9879)', () => {
  assert.ok(missing(gd, [older]));
  assert.ok(missing(gd, [older, { ...bridge, category: 'broadway' }]));
});
test('the matching run clears it, as does the allowlist', () => {
  assert.ok(!missing(gd, [older, bridge]));
  assert.ok(!missing(gd, [older], { allow: { r: 'x' } }));
});
test('runs outside London, little-logged, or before 2017 are ignored; a missing date is not', () => {
  assert.ok(!missing({ ...gd, city: 'New York' }, []));
  assert.ok(!missing({ ...gd, audienceRatingsCount: 3 }, []));
  assert.ok(!missing({ ...gd, openingDate: '2015-01-01' }, []));
  assert.ok(missing({ ...gd, openingDate: undefined }, []));
  assert.ok(!missing({ ...gd, openingDate: undefined }, [bridge]));
});
test('a partly matching title counts only at the same venue', () => {
  const story = run('The Story', 'National Theatre Olivier', '2026-08-27');
  assert.ok(missing(story, [page('Dirty Dancing: The Classic Story on Stage', 'Dominion Theatre', '2026-08-20', '2026-10-01')]));
  const dorian = run('The Picture of Dorian Gray', 'Theatre Royal Haymarket', '2024-02-06');
  assert.ok(missing(dorian, [page('Dorian: The Musical', 'Southwark Playhouse', '2024-02-04', '2024-08-10')]));
  assert.ok(!missing(run('Cabaret', 'Playhouse Theatre', '2021-11-15'),
    [page('Cabaret at the Kit Kat Club', 'Playhouse Theatre', '2021-12-12', undefined, { status: 'open' })]));
  assert.ok(!missing(run('Just For One Day', 'Judi Dench Theatre (formerly Shaftesbury Theatre)', '2025-05-15'),
    [page('Just For One Day: The Live Aid Musical', 'Shaftesbury Theatre', '2025-05-15', '2026-01-10')]));
});
test('an undated page covers a run only at the same venue', () => {
  assert.ok(missing(gd, [page('Guys and Dolls', 'Savoy Theatre')]));
  assert.ok(!missing(gd, [page('Guys and Dolls', 'Bridge Theatre')]));
  assert.ok(!missing(gd, [page('Guys and Dolls', 'Bridge Theatre', 'TBA', undefined, { openingDate: '2023-03-14' })]));
  assert.ok(missing(gd, [page('Guys and Dolls', 'Bridge Theatre', 'TBA', undefined, { openingDate: '2018-01-01' })]), 'TBA falls back to the opening date');
});
test('a closed page with no closing date does not cover a later revival', () => {
  assert.ok(missing(gd, [page('Guys and Dolls', 'Bridge Theatre', '2018-01-01')]));
  assert.ok(!missing(gd, [page('Guys and Dolls', 'Bridge Theatre', '2018-01-01', undefined, { status: 'open' })]));
});
test('the date margin is weeks, not a season', () => {
  assert.ok(!missing(gd, [page('Guys and Dolls', 'Bridge Theatre', '2023-05-01', '2023-09-01')]));
  assert.ok(missing(gd, [page('Guys and Dolls', 'Bridge Theatre', '2023-07-01', '2023-09-01')]));
});
test('a page covers an earlier run it declares (BRO-10052)', () => {
  const menier = run('The Producers', 'Menier Chocolate Factory', '2024-12-09');
  const garrick = page('The Producers', 'Garrick Theatre', '2025-08-30', '2026-09-19');
  assert.ok(missing(menier, [garrick]));
  assert.ok(!missing(menier, [{ ...garrick, priorRuns: [{ venue: 'Menier Chocolate Factory', openingDate: '2024-12-09', closingDate: '2025-03-01' }] }]));
  assert.ok(missing(menier, [{ ...garrick, priorRuns: [{ venue: 'Menier Chocolate Factory' }] }]), 'an undated earlier run covers nothing');
});
test('different houses that share a word are different venues; 100 ratings is the floor (BRO-10052)', () => {
  const at = (a, b) => missing(run('Macbeth', a, '2024-02-10'), [page('Macbeth', b, '2024-02-01', '2024-03-01')]);
  for (const [a, b] of [['Old Vic', 'Young Vic'], ['Victoria Palace Theatre', 'The Other Palace'], ['Apollo Theatre', 'Eventim Apollo'], ["Regent's Park Open Air Theatre", 'Park Theatre']])
    assert.ok(at(a, b), `${a} is not ${b}`);
  assert.ok(!at('The Old Vic', 'Old Vic Theatre'));
  assert.ok(missing({ ...gd, audienceRatingsCount: 100 }, []));
  assert.ok(!missing({ ...gd, audienceRatingsCount: 99 }, []));
});
test('the same title at another venue does not cover a run, unless listed as the same production (BRO-10052)', () => {
  const dockX = run('Macbeth', 'Dock X', '2024-02-10');
  const donmar = page('Macbeth', 'Donmar Warehouse', '2023-12-08', '2024-02-10', { id: 'macbeth-off-west-end-2023' });
  assert.ok(missing(dockX, [donmar]));
  const coveredElsewhere = { r: donmar.id };
  assert.ok(!missing(dockX, [donmar], { coveredElsewhere }));
  assert.ok(missing(dockX, [], { coveredElsewhere }), 'the listed page must still exist');
});
test('fan events and solo concerts are not shows; a show with "live" in its title is (BRO-10052)', () => {
  for (const t of ['West End Live', 'Musical Con', 'Aaron Tveit in Concert', 'Jamie Muscato Live 2026', 'Someone Live in London', 'Jeremy Jordan - Live at The Royal Albert Hall'])
    assert.ok(!missing(run(t, 'London Palladium', '2025-04-19'), []), t);
  assert.ok(missing(run('Private Lives', 'Ambassadors Theatre', '2023-09-07'), []));
  assert.ok(missing(run('We Live in Cairo', 'Ambassadors Theatre', '2023-09-07'), []));
  assert.ok(missing(run('A Musical Confession', 'Ambassadors Theatre', '2023-09-07'), []));
  assert.ok(missing(run('Long Live the King', 'Ambassadors Theatre', '2023-09-07'), []));
});
