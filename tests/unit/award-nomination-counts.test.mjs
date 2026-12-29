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
