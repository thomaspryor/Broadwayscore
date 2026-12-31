// BRO-10235: numbers and labels a picture review caught printing wrong.
// Each test calls the real function, or scans every page that could repeat the mistake.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const root = path.resolve(new URL('../..', import.meta.url).pathname);
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const { tonyTally } = require('../../scripts/lib/tony-tally.js');
const { mobileOtherAwards } = require('../../scripts/lib/mobile-feed-fields.js');
const { parseOlivierPage, attributeOliviers, applyOliviers } = require('../../scripts/lib/olivier-attribution.js');

test('Tony count is nominations, not categories: two nominees in one category are two', () => {
  const t = tonyTally({
    wins: ['Best Musical', 'Best Actor in a Musical'],
    nominatedFor: ['Best Musical', 'Best Actor in a Musical', 'Best Actor in a Musical', 'Best Choreography', 'Best Featured Actress in a Musical', 'Best Featured Actress in a Musical'],
  });
  assert.equal(t.wins, 2);
  assert.equal(t.noms, 6);
  assert.deepEqual(t.lostCategories, ['Best Choreography', 'Best Featured Actress in a Musical'], 'each category listed once');
  assert.deepEqual(tonyTally(undefined), { wins: 0, noms: 0, wonCategories: [], lostCategories: [] });
  assert.equal(tonyTally({ wins: ['Special Award'], nominatedFor: [] }).noms, 1);
});

test('the site card and the app feed both use tonyTally', () => {
  assert.match(read('src/components/AwardScoreCard.tsx'), /tonyTally\(tony\)/);
  const gen = read('scripts/generate-mobile-show-details.js');
  assert.match(gen, /tn: [^\n]*tonyTally\(awardsEntry\.tony\)\.noms/);
  assert.doesNotMatch(gen, /new Set\(awardsEntry\.tony\.nominatedFor/);
});

test('Oliviers: a second nominee whose show sits in a spanning cell is counted', () => {
  const page = `<table class="wikitable"><tr><th>Year</th><th>Actor</th><th>Show</th></tr>
    <tr><td rowspan="3">2018</td><td style="background:#B0C4DE">Michael Jibson</td><td style="background:#B0C4DE"><i>Hamilton</i></td></tr>
    <tr><td>Jason Pennycooke</td><td rowspan="2"><i>Hamilton</i></td></tr>
    <tr><td>Cleve September</td></tr>
    <tr><td rowspan="2">2019</td><td style="background:#B0C4DE">Someone Else</td><td><i>Come from Away</i></td></tr>
    <tr><td>No Show Named</td></tr></table>`;
  const years = parseOlivierPage(page);
  assert.deepEqual(years[0].entries.map((e) => [e.people, e.show, e.won]), [
    ['Michael Jibson', 'Hamilton', true], ['Jason Pennycooke', 'Hamilton', false], ['Cleve September', 'Hamilton', false],
  ]);
  assert.equal(years[1].entries.length, 1, 'a span never leaks past its rows');

  const shows = [{ id: 'hamilton-west-end', title: 'Hamilton', category: 'west-end', openingDate: '2017-12-21' }];
  const stored = {};
  applyOliviers(stored, attributeOliviers({ 'Best Actor in a Supporting Role in a Musical': [years[0]] }, shows));
  const node = stored['hamilton-west-end'].olivier;
  assert.equal(node.nominationCount, 3);
  assert.equal(node.nominations, 1, 'the Award Score still reads the category count');
  assert.deepEqual(mobileOtherAwards({ olivier: node }), [{ n: 'Olivier', w: 1, nm: 3 }]);
});

test('Oliviers: one nominee printed on two pages of the same award is one nomination', () => {
  const entries = [{ show: 'Hamilton', people: 'David Korins', won: false }];
  const shows = [{ id: 'hamilton-west-end', title: 'Hamilton', category: 'west-end', openingDate: '2017-12-21' }];
  const honors = attributeOliviers({ 'Best Set Design': [{ year: 2018, entries }], 'Best Set Designer': [{ year: 2018, entries }] }, shows);
  assert.equal(honors.get('hamilton-west-end').nominationCount, 1);
});

// RULE21 BRO-10244: exercise collection, merging, counting and both displays.
const { parseCategoryPage } = require('../../scripts/lib/precursor-category-parser.js');
const { parseWinnersNomineesCell, mergeYearIntoBaseline } = require('../../scripts/lib/year-page-precursor.js');
const { extractYearEntries } = require('../../scripts/lib/whatsonstage-parser.js');
const { toOccEntry } = require('../../scripts/lib/occ-official.js');
const { toYearEntry, resolveYear } = require('../../scripts/lib/lortel-official.js');
const { mergeYearEntry } = require('../../scripts/lib/precursor-wikipedia.js');
const { extractCategoryEntries } = require('../../scripts/lib/evening-standard-parser.js');
const { hasNamesakeInSeason } = require('../../scripts/lib/precursor-attribution.js');
const { awardNominationCount, nominationCandidates, createNominationCounter } = require('../../scripts/lib/award-nomination-count.js');

const coNominees = [
  { person: 'First Actor', show: 'Example Musical', won: true },
  { person: 'Second Actor', show: 'Example Musical', won: false },
  { person: 'Design Team A and B', show: 'Other Musical', won: false },
];
const countShow = (entry, show = 'Example Musical') => entry.nominees.filter(n => n === show).length;

test('Drama Desk and Drama League category pages keep co-nominees, including a spanning show cell', () => {
  const html = `<table class="wikitable"><tr><th>Year</th><th>Actor</th><th>Production</th></tr>
    <tr><td rowspan="3">2024</td><td><b>First Actor</b></td><td rowspan="2"><i>Example Musical</i></td></tr>
    <tr><td>Second Actor</td></tr>
    <tr><td>Third Actor</td><td><i>Other Musical</i></td></tr>
    <tr><td>2025</td><td>Fourth Actor</td><td><i>Other Musical</i></td></tr></table>`;
  const rows = parseCategoryPage(html);
  assert.equal(countShow(rows[0]), 2);
  assert.equal(countShow(rows[1]), 0, 'a show span must not leak into the next year');
});

test('year-page bullets and their baseline merge keep separate nominees and one collaborative nomination', () => {
  const entry = { year: 2024, ...parseWinnersNomineesCell("* '''[[First Actor]], ''[[Example Musical]]'''''\n* [[Second Actor]], ''[[Example Musical]]''\n* [[Design Team A]] and [[Design Team B]], ''[[Other Musical]]''") };
  assert.equal(countShow(entry), 2);
  assert.equal(countShow(entry, 'Other Musical'), 1);
  const baseline = { Acting: [{ year: 2024, winner: 'Example Musical', nominees: ['Example Musical'] }] };
  assert.equal(countShow(mergeYearIntoBaseline(baseline, 2024, { Acting: entry }).Acting[0]), 2);
});

test('Outer Critics and Lortel count rows, without counting the winner twice', () => {
  for (const collect of [toOccEntry, toYearEntry]) {
    const entry = collect(2024, coNominees);
    assert.equal(countShow(entry), 2);
    assert.equal(countShow(entry, 'Other Musical'), 1);
  }
});

test('Lortel refresh restores co-nominees even when the stored winner is unchanged', () => {
  const stored = { year: 2024, winner: 'First Actor', nominees: ['First Actor', 'Example Musical', 'Other Musical'] };
  const options = { year: 2024, category: 'Outstanding Lead Actor in a Musical', rows: coNominees, listed: [coNominees[0]], stored };
  const refreshed = resolveYear(options);
  assert.ok(refreshed, 'same winner must not freeze a deduplicated nominee list');
  assert.equal(countShow(refreshed), 2);
  assert.equal(resolveYear({ ...options, stored: refreshed }), null, 'a second refresh changes nothing');
});

test('Lortel winners-list reconciliation keeps the losing co-nominee', () => {
  const rows = coNominees.map(r => ({ ...r, won: r.show === 'Other Musical' }));
  const entry = resolveYear({ year: 2024, category: 'Outstanding Lead Actor in a Musical', rows, listed: [coNominees[0]] });
  assert.equal(countShow(entry), 2);
});

test('WhatsOnStage includes winning and losing nominees from the same show, in flat and nested lists', () => {
  for (const cell of [
    '<ul><li><b>First Actor, <i>Example Musical</i></b><ul><li>Second Actor, <i>Example Musical</i></li></ul></li></ul>',
    '<ul><li><b>First Actor, <i>Example Musical</i></b></li><li>Second Actor, <i>Example Musical</i></li></ul>',
  ]) {
    const [entry] = extractYearEntries(`<table class="wikitable"><tr><th>Best Performer</th></tr><tr><td>${cell}</td></tr></table>`, 2024);
    assert.equal(countShow(entry), 2);
  }
});

test('source merge keeps multiplicity without accumulating repeated scrapes', () => {
  const stored = { year: 2024, winner: 'Example Musical', winnerPersonName: 'First Actor', nominees: ['Example Musical', 'Other Musical'] };
  const scraped = { year: 2024, winner: 'First Actor', nominees: ['First Actor', 'Example Musical', 'Example Musical', 'Other Musical'] };
  const merged = mergeYearEntry(stored, scraped);
  assert.equal(countShow(merged), 2);
  assert.deepEqual(mergeYearEntry(merged, scraped), merged);
  assert.equal(countShow(mergeYearEntry(merged, stored)), 2, 'a less detailed scrape cannot lose a co-nominee');
});

test('each smaller ceremony displays nominationCount in the mobile feed and the site', () => {
  for (const key of ['dramadesk', 'outerCriticsCircle', 'dramaLeague', 'lortel', 'whatsOnStage']) {
    const node = { wins: ['Acting'], nominatedFor: ['Acting'], nominations: 1, nominationCount: 2 };
    assert.equal(mobileOtherAwards({ [key]: node })[0].nm, 2);
  }
  assert.match(read('src/components/AwardScoreCard.tsx'), /awardNominationCount\(node\)/);
});

test('the Evening Standard cousin also keeps two actors from the same show', () => {
  const page = `<table class="wikitable"><tr><th>Ceremony</th><th>Actor</th><th>Work</th></tr>
    <tr><td>60th</td></tr><tr><td><b>First Actor</b></td><td><b>Example Musical</b></td></tr>
    <tr><td>Second Actor</td><td>Example Musical</td></tr></table>`;
  assert.equal(countShow(extractCategoryEntries(page, 'Best Actor', 1900)[0]), 2);
});

test('explicit tie winners restore missing nominees without adding the winner twice', () => {
  const winners = coNominees.slice(0, 2);
  assert.deepEqual(nominationCandidates({ nominees: ['Example Musical'] }, winners), ['Example Musical', 'Example Musical']);
  const entry = { nominees: ['Example Musical', 'Example Musical', 'Other Musical'] };
  assert.deepEqual(nominationCandidates(entry, winners), entry.nominees);
});

test('enrichment counts nominees separately from scoring categories and does not accumulate on reruns', () => {
  for (const ceremony of ['dramadesk', 'outerCriticsCircle', 'dramaLeague', 'lortel', 'whatsOnStage']) {
    const node = { nominations: 2, nominatedFor: ['Acting', 'Design'], wins: ['Acting'] };
    const shows = { fixture: { [ceremony]: node } };
    const before = structuredClone(node);
    const run = () => {
      const counter = createNominationCounter();
      counter.add(2024, 'Acting', ['fixture', 'fixture']);
      counter.add(2024, 'Design', ['fixture']); // a team is one nominee
      counter.add(2024, 'Acting', ['fixture', 'fixture']); // synonym source page
      counter.apply(shows, ceremony);
    };
    run();
    assert.equal(node.nominationCount, 3);
    assert.deepEqual({ ...node, nominationCount: undefined }, { ...before, nominationCount: undefined });
    run();
    assert.equal(node.nominationCount, 3);
    assert.equal(mobileOtherAwards(shows.fixture)[0].nm, 3);
  }
  const writer = read('scripts/enrich-awards-with-precursors.js');
  for (const pattern of [/nominationCandidates\(yearEntry, explicitWinnerEntries\)/, /nominationCounter\.add\(yearEntry\.year, scrapedCategory, matchedNominees\)/, /nominationCounter\.apply\(awardsShows, fieldKey, \(id\) => hasNamesakeInSeason\(id, fieldKey\)\)/]) assert.match(writer, pattern);
});

test('withdrawn categories and linked later runs use the final attribution', () => {
  const shows = { first: { lortel: { nominatedFor: ['Acting', 'Older'], wins: [] } }, later: { lortel: { nominatedFor: ['Acting'], wins: [] } } };
  const counter = createNominationCounter();
  counter.add(2024, 'Acting', ['first', 'first']);
  counter.add(2024, 'Wrong production', ['first']);
  counter.copy('first', 'later');
  counter.apply(shows, 'lortel');
  assert.equal(shows.first.lortel.nominationCount, 3);
  assert.equal(shows.later.lortel.nominationCount, 2);
});

test('legacy numbers and arrays remain lower bounds when the collected list is incomplete', () => {
  assert.equal(awardNominationCount({ nominations: 5, nominationCount: 2, nominatedFor: ['Acting'] }), 5);
  assert.equal(awardNominationCount({ nominations: ['Acting', 'Design'] }), 2);
  assert.equal(awardNominationCount({ wins: ['Acting'] }), 0, 'wins-only ceremonies keep their existing display');
  assert.equal(awardNominationCount(undefined), 0);
  const shows = { fixture: { dramadesk: { nominations: 5, nominatedFor: ['Acting'], wins: [] } } };
  const counter = createNominationCounter();
  counter.add(2024, 'Acting', ['fixture', 'fixture']);
  counter.apply(shows, 'dramadesk');
  assert.equal(mobileOtherAwards(shows.fixture)[0].nm, 5, 'partial source coverage must not lower a known total');
});

test('two spellings of one show are one nomination; co-nominees still count; stale totals are cleared', () => {
  const shows = {
    a: { lortel: { nominatedFor: ['Featured Actor'], wins: [] } },
    stale: { lortel: { nominatedFor: ['Acting'], wins: [], nominationCount: 3 } },
  };
  const counter = createNominationCounter();
  counter.add(2026, 'Featured Actor', [['a', 'Oh Happy Day!'], ['a', 'Oh Happy Day!'], ['a', 'Oh, Happy Day!'], ['a', 'Oh, Happy Day!']]);
  counter.apply(shows, 'lortel');
  assert.equal(shows.a.lortel.nominationCount, 2);
  assert.equal(shows.stale.lortel.nominationCount, undefined);
});

test('a title repeated outside the acting categories is one nomination', () => {
  const shows = { a: { lortel: { nominatedFor: ['Outstanding Musical', 'Best Shakespearean Production', 'Best Performer in a Musical'], wins: [] } } };
  const counter = createNominationCounter();
  counter.add(2008, 'Outstanding Musical', [['a', 'Slug Bearers'], ['a', 'Slug Bearers']]);
  counter.add(2010, 'Best Shakespearean Production', [['a', 'Hamlet'], ['a', 'Hamlet']]);
  counter.add(2010, 'Best Performer in a Musical', [['a', 'Hamlet'], ['a', 'Hamlet']]);
  counter.apply(shows, 'lortel');
  assert.equal(shows.a.lortel.nominationCount, 4);
});

test('two productions of one title in the same awards season do not pool their nominees', () => {
  const shows = { 'the-wild-party-2000': { dramadesk: { nominatedFor: ['Outstanding Actor in a Musical'], wins: [] } } };
  const counter = createNominationCounter();
  counter.add(2000, 'Outstanding Actor in a Musical', ['the-wild-party-2000', 'the-wild-party-2000']);
  counter.apply(shows, 'dramadesk', (id) => hasNamesakeInSeason(id, 'dramadesk'));
  assert.equal(shows['the-wild-party-2000'].dramadesk.nominationCount, 1);
});
