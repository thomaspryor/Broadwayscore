import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { JSDOM } = require('jsdom');
const { parseNydccWinners, assertFullHistory } = require('../../scripts/lib/nydcc-list-parser.js');

const page = `
  <h3>Best Musical</h3>
  <ul><li>1970: <i>Company</i> – Stephen Sondheim</li></ul>
  <ul><li>1987: <i>Les Misérables</i> – Schönberg</li><li>2018: No award given</li></ul>
  <h3>Best American Play[edit]</h3>
  <ul><li>1984: <i>Glengarry Glen Ross</i> – David Mamet</li></ul>
  <h2>Runners-up</h2>
  <ul><li>1988: <i>Not a winner</i></li></ul>
  <table class="wikitable"><tr><th>Year</th><th>Show</th><th>Author(s)</th><th>Nominated for</th></tr>
    <tr><td>1987</td><td>Me and My Girl</td><td>x</td><td>Best Musical</td></tr>
    <tr><td>1991</td><td>The Secret Garden</td><td>x</td><td>Best Musical</td></tr></table>`;

test('reads every column of a category and never the runners-up', () => {
  const out = parseNydccWinners(new JSDOM(page).window.document, { minYear: 1970 });
  assert.deepEqual(out['Best Musical'], [
    { year: 1970, winner: 'Company' }, { year: 1987, winner: 'Les Misérables' }, { year: 2018, noAward: true },
  ]);
  assert.deepEqual(out['Best American Play'], [{ year: 1984, winner: 'Glengarry Glen Ross' }]);
});

test('minYear is respected', () => {
  const out = parseNydccWinners(new JSDOM(page).window.document, { minYear: 1980 });
  assert.equal(out['Best Musical'][0].year, 1987);
});

test('a half-read page stops the scrape instead of erasing stored winners', () => {
  assert.throws(() => assertFullHistory(new JSDOM(page).window.document), /"Best Play": read 0 winners/);
});
